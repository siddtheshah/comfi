import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  BPF_LOADER_UPGRADEABLE_ID,
  inspectProgramUpgradeAuthority,
  loadKeypairFile,
  parseKeypairJson,
  parseLocalnetRpcUrl,
  parseUpgradeableProgramData,
  readEnvVarFromDotEnv,
  readOptionalFileText,
  resolveBootstrapAdministrator,
  writeRestrictedKeypairFile,
} from './localnet-authority.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, '..');

function buildProgramAccounts(programId, upgradeAuthority, slot = 42n) {
  const [programData] = PublicKey.findProgramAddressSync(
    [programId.toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  );

  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  programData.toBuffer().copy(programBytes, 4);

  const programDataBytes = Buffer.alloc(64);
  programDataBytes.writeUInt32LE(3, 0);
  programDataBytes.writeBigUInt64LE(slot, 4);
  if (upgradeAuthority) {
    programDataBytes[12] = 1;
    upgradeAuthority.toBuffer().copy(programDataBytes, 13);
  } else {
    programDataBytes[12] = 0;
  }

  return {
    programData,
    programAccount: {
      executable: true,
      owner: BPF_LOADER_UPGRADEABLE_ID,
      data: programBytes,
    },
    programDataAccount: {
      executable: false,
      owner: BPF_LOADER_UPGRADEABLE_ID,
      data: programDataBytes,
    },
  };
}

test('parseLocalnetRpcUrl accepts loopback endpoints and rejects external or malformed URLs', () => {
  assert.equal(parseLocalnetRpcUrl('http://127.0.0.1:8899'), 'http://127.0.0.1:8899');
  assert.equal(parseLocalnetRpcUrl('  http://localhost:18899  '), 'http://localhost:18899');
  assert.equal(parseLocalnetRpcUrl('https://127.0.0.1:8899'), 'https://127.0.0.1:8899');

  for (const invalid of [
    '',
    '   ',
    null,
    'not-a-url',
    'file:///tmp/rpc',
    'https://api.devnet.solana.com',
    'https://api.mainnet-beta.solana.com',
    'http://localhost.evil.com:8899',
    'http://user:secret@127.0.0.1:8899',
  ]) {
    assert.throws(() => parseLocalnetRpcUrl(invalid));
  }
});

test('parseKeypairJson, loadKeypairFile, and writeRestrictedKeypairFile validate inputs and enforce 0600 mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfi-auth-kp-'));
  try {
    const keypair = Keypair.generate();
    const filePath = join(dir, 'nested', 'authority.json');
    await writeRestrictedKeypairFile(filePath, keypair);

    const fileStats = await stat(filePath);
    assert.equal(fileStats.mode & 0o777, 0o600);

    const loaded = await loadKeypairFile(filePath);
    assert.equal(loaded.publicKey.toBase58(), keypair.publicKey.toBase58());

    assert.throws(() => parseKeypairJson('', 'empty'), /content is empty/);
    assert.throws(() => parseKeypairJson('{not-json', 'broken'));
    assert.throws(() => parseKeypairJson('[]', 'short'), /64-byte array/);
    assert.throws(() => parseKeypairJson(JSON.stringify(Array(64).fill(256)), 'oob'), /integer 0\.\.255/);
    assert.throws(() => parseKeypairJson(JSON.stringify(Array(64).fill(-1)), 'neg'), /integer 0\.\.255/);
    await assert.rejects(() => loadKeypairFile(''), /non-empty string/);
    await assert.rejects(() => loadKeypairFile(join(dir, 'missing.json')), { code: 'ENOENT' });
    await assert.rejects(() => writeRestrictedKeypairFile('', keypair), /non-empty string/);
    await assert.rejects(() => writeRestrictedKeypairFile(filePath, {}), /Solana Keypair/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseUpgradeableProgramData and inspectProgramUpgradeAuthority parse authority and reject invalid layouts', async () => {
  const programId = new PublicKey('3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP');
  const authority = Keypair.generate().publicKey;
  const fixture = buildProgramAccounts(programId, authority, 123n);

  const parsed = parseUpgradeableProgramData(programId, fixture.programAccount, fixture.programDataAccount);
  assert.equal(parsed.programData.toBase58(), fixture.programData.toBase58());
  assert.equal(parsed.deployedSlot, 123n);
  assert.equal(parsed.upgradeAuthority?.toBase58(), authority.toBase58());

  const immutableFixture = buildProgramAccounts(programId, null, 99n);
  const immutableParsed = parseUpgradeableProgramData(
    programId,
    immutableFixture.programAccount,
    immutableFixture.programDataAccount,
  );
  assert.equal(immutableParsed.upgradeAuthority, null);

  const fakeConnection = {
    async getAccountInfo(address) {
      if (address.equals(programId)) return fixture.programAccount;
      if (address.equals(fixture.programData)) return fixture.programDataAccount;
      return null;
    },
  };
  const inspected = await inspectProgramUpgradeAuthority(fakeConnection, programId);
  assert.equal(inspected.upgradeAuthority?.toBase58(), authority.toBase58());

  // Negative / escalation cases
  assert.throws(() => parseUpgradeableProgramData(programId, null, fixture.programDataAccount), /not deployed/);
  assert.throws(
    () => parseUpgradeableProgramData(programId, { ...fixture.programAccount, executable: false }, fixture.programDataAccount),
    /not executable/,
  );
  assert.throws(
    () => parseUpgradeableProgramData(programId, { ...fixture.programAccount, owner: SystemProgram.programId }, fixture.programDataAccount),
    /BPFLoaderUpgradeable/,
  );

  const badProgramTag = Buffer.from(fixture.programAccount.data);
  badProgramTag.writeUInt32LE(1, 0);
  assert.throws(
    () => parseUpgradeableProgramData(programId, { ...fixture.programAccount, data: badProgramTag }, fixture.programDataAccount),
    /UpgradeableLoaderState::Program/,
  );

  const wrongProgramDataPtr = Buffer.from(fixture.programAccount.data);
  Keypair.generate().publicKey.toBuffer().copy(wrongProgramDataPtr, 4);
  assert.throws(
    () => parseUpgradeableProgramData(programId, { ...fixture.programAccount, data: wrongProgramDataPtr }, fixture.programDataAccount),
    /points to ProgramData/,
  );

  assert.throws(() => parseUpgradeableProgramData(programId, fixture.programAccount, null), /Missing ProgramData/);
  assert.throws(
    () => parseUpgradeableProgramData(programId, fixture.programAccount, { ...fixture.programDataAccount, owner: SystemProgram.programId }),
    /BPFLoaderUpgradeable/,
  );

  const shortProgramData = Buffer.alloc(44);
  shortProgramData.writeUInt32LE(3, 0);
  assert.throws(
    () => parseUpgradeableProgramData(programId, fixture.programAccount, { ...fixture.programDataAccount, data: shortProgramData }),
    /UpgradeableLoaderState::ProgramData/,
  );

  const badOptionTag = Buffer.from(fixture.programDataAccount.data);
  badOptionTag[12] = 2;
  assert.throws(
    () => parseUpgradeableProgramData(programId, fixture.programAccount, { ...fixture.programDataAccount, data: badOptionTag }),
    /invalid upgrade authority tag/,
  );

  await assert.rejects(() => inspectProgramUpgradeAuthority(null, programId), /getAccountInfo/);
});

test('readEnvVarFromDotEnv reads configured values, returns null when missing, and rejects invalid arguments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfi-auth-env-'));
  try {
    const envPath = join(dir, '.env');
    assert.equal(await readEnvVarFromDotEnv(envPath, 'LOCALNET_PAYER_KEYPAIR'), null);

    await writeFile(
      envPath,
      [
        '# comment',
        'EMPTY_VAR=',
        'LOCALNET_PAYER_KEYPAIR=/tmp/custom-payer.json',
        'export QUOTED_VAR="/tmp/quoted-payer.json"',
        "SINGLE_QUOTED='/tmp/single.json'",
      ].join('\n'),
      'utf8',
    );
    assert.equal(await readEnvVarFromDotEnv(envPath, 'LOCALNET_PAYER_KEYPAIR'), '/tmp/custom-payer.json');
    assert.equal(await readEnvVarFromDotEnv(envPath, 'QUOTED_VAR'), '/tmp/quoted-payer.json');
    assert.equal(await readEnvVarFromDotEnv(envPath, 'SINGLE_QUOTED'), '/tmp/single.json');
    assert.equal(await readEnvVarFromDotEnv(envPath, 'EMPTY_VAR'), null);
    assert.equal(await readEnvVarFromDotEnv(envPath, 'MISSING_VAR'), null);

    await assert.rejects(() => readEnvVarFromDotEnv('', 'LOCALNET_PAYER_KEYPAIR'), /non-empty string/);
    await assert.rejects(() => readEnvVarFromDotEnv(envPath, '123-BAD'), /Invalid environment variable name/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveBootstrapAdministrator auto-aligns deploy payer without manual copy and escalates on mismatches or corrupt files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfi-auth-resolve-'));
  try {
    const deployAuthority = Keypair.generate();
    const staleAuthority = Keypair.generate();
    const wrongExplicit = Keypair.generate();

    const payerPath = join(dir, 'deploy-payer.json');
    const wrongPath = join(dir, 'wrong.json');
    await writeRestrictedKeypairFile(payerPath, deployAuthority);
    await writeRestrictedKeypairFile(wrongPath, wrongExplicit);

    // 1. Fresh state dir (no administrator.json yet): auto-syncs from configured deploy payer
    const freshStateDir = join(dir, 'state-fresh');
    const fromPayer = await resolveBootstrapAdministrator({
      expectedAuthority: deployAuthority.publicKey,
      stateDir: freshStateDir,
      configuredPayerPath: payerPath,
      isIsolatedStateDir: false,
    });
    assert.equal(fromPayer.keypair.publicKey.toBase58(), deployAuthority.publicKey.toBase58());
    assert.equal(fromPayer.sourcePath, payerPath);
    assert.equal(fromPayer.synced, true);
    const syncedPath = join(freshStateDir, 'administrator.json');
    assert.equal((await stat(syncedPath)).mode & 0o777, 0o600);
    assert.equal((await loadKeypairFile(syncedPath)).publicKey.toBase58(), deployAuthority.publicKey.toBase58());

    // 2. Subsequent call reuses already-aligned administrator.json without rewriting
    const reused = await resolveBootstrapAdministrator({
      expectedAuthority: deployAuthority.publicKey,
      stateDir: freshStateDir,
      configuredPayerPath: payerPath,
      isIsolatedStateDir: false,
    });
    assert.equal(reused.sourcePath, syncedPath);
    assert.equal(reused.synced, false);

    // 3. Stale administrator.json gets replaced with matching deploy payer automatically
    const staleStateDir = join(dir, 'state-stale');
    await writeRestrictedKeypairFile(join(staleStateDir, 'administrator.json'), staleAuthority);
    await chmod(join(staleStateDir, 'administrator.json'), 0o644);
    const realigned = await resolveBootstrapAdministrator({
      expectedAuthority: deployAuthority.publicKey,
      stateDir: staleStateDir,
      configuredPayerPath: payerPath,
      isIsolatedStateDir: false,
    });
    assert.equal(realigned.sourcePath, payerPath);
    assert.equal(realigned.synced, true);
    assert.equal((await stat(join(staleStateDir, 'administrator.json'))).mode & 0o777, 0o600);
    assert.equal(
      (await loadKeypairFile(join(staleStateDir, 'administrator.json'))).publicKey.toBase58(),
      deployAuthority.publicKey.toBase58(),
    );

    // 4. Explicit --administrator matches and syncs into isolated state dir
    const explicitStateDir = join(dir, 'state-explicit');
    const fromExplicit = await resolveBootstrapAdministrator({
      expectedAuthority: deployAuthority.publicKey,
      stateDir: explicitStateDir,
      explicitAdministratorPath: payerPath,
      isIsolatedStateDir: true,
    });
    assert.equal(fromExplicit.sourcePath, payerPath);
    assert.equal(fromExplicit.synced, true);
    assert.equal(
      (await loadKeypairFile(join(explicitStateDir, 'administrator.json'))).publicKey.toBase58(),
      deployAuthority.publicKey.toBase58(),
    );

    // 5. Negative: explicit --administrator mismatch escalates even when configuredPayerPath matches
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: freshStateDir,
        explicitAdministratorPath: wrongPath,
        configuredPayerPath: payerPath,
      }),
      /Administrator keypair mismatch/,
    );

    // 6. Negative: explicit empty or missing administrator path escalates immediately
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: freshStateDir,
        explicitAdministratorPath: '   ',
      }),
      /cannot be empty/,
    );
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: freshStateDir,
        explicitAdministratorPath: join(dir, 'does-not-exist.json'),
      }),
      { code: 'ENOENT' },
    );

    // 7. Negative: no candidate matches -> escalates and does NOT fabricate a random administrator.json
    const emptyStateDir = join(dir, 'state-unmatched');
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: emptyStateDir,
        configuredPayerPath: wrongPath,
        defaultPayerPath: join(dir, 'missing-default-payer.json'),
        isIsolatedStateDir: false,
      }),
      /Bootstrap administrator mismatch/,
    );
    await assert.rejects(() => readFile(join(emptyStateDir, 'administrator.json')), { code: 'ENOENT' });

    // 8. Negative: isolated state dir never falls back to global defaultPayerPath
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: emptyStateDir,
        defaultPayerPath: payerPath,
        isIsolatedStateDir: true,
      }),
      /Bootstrap administrator mismatch/,
    );

    // 9. Negative: corrupt administrator.json escalates immediately instead of falling back
    const corruptStateDir = join(dir, 'state-corrupt');
    await writeRestrictedKeypairFile(join(corruptStateDir, 'administrator.json'), staleAuthority);
    await writeFile(join(corruptStateDir, 'administrator.json'), '{"corrupt": true}', 'utf8');
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: corruptStateDir,
        configuredPayerPath: payerPath,
      }),
      /expected a 64-byte array/,
    );

    // 10. Negative: non-ENOENT filesystem errors (such as EISDIR) escalate immediately
    const dirAtKeyPath = join(dir, 'state-eisdir', 'administrator.json');
    await mkdir(dirAtKeyPath, { recursive: true });
    assert.equal(await readOptionalFileText(join(dir, 'definitely-missing.txt')), null);
    await assert.rejects(() => readOptionalFileText(dirAtKeyPath), { code: 'EISDIR' });
    await assert.rejects(
      () => resolveBootstrapAdministrator({
        expectedAuthority: deployAuthority.publicKey,
        stateDir: join(dir, 'state-eisdir'),
        configuredPayerPath: payerPath,
      }),
      { code: 'EISDIR' },
    );

    // 11. Negative: invalid parameters escalate immediately
    await assert.rejects(() => resolveBootstrapAdministrator(null), /options object/);
    await assert.rejects(
      () => resolveBootstrapAdministrator({ expectedAuthority: 'not-a-pubkey', stateDir: emptyStateDir }),
      /PublicKey/,
    );
    await assert.rejects(
      () => resolveBootstrapAdministrator({ expectedAuthority: deployAuthority.publicKey, stateDir: '' }),
      /non-empty path/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('create-test-pool.mjs and localnet-setup.sh reject invalid CLI options and non-loopback RPCs', () => {
  const runNodeExpectFail = (args, pattern) => {
    assert.throws(
      () => execFileSync(process.execPath, [resolve(scriptsDir, 'create-test-pool.mjs'), ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      (error) => {
        assert.notEqual(error.status, 0);
        assert.match(error.stderr, pattern);
        return true;
      },
    );
  };

  runNodeExpectFail(['--rpc-url=https://api.devnet.solana.com'], /Refusing to run outside localnet/);
  runNodeExpectFail(['--program-id=123'], /Invalid public key input/);
  runNodeExpectFail(['--administrator='], /requires a non-empty value/);
  runNodeExpectFail(['--state-dir='], /requires a non-empty value/);
  runNodeExpectFail(['--unknown-option=1'], /Unsupported option/);
  runNodeExpectFail(['unexpected-arg'], /Unsupported positional argument/);
  runNodeExpectFail(['--operation=invalid'], /Invalid operation/);

  const runSetupExpectFail = (envOverrides, pattern) => {
    assert.throws(
      () => execFileSync('bash', [resolve(scriptsDir, 'localnet-setup.sh')], {
        cwd: repoRoot,
        env: { ...process.env, ...envOverrides },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      (error) => {
        assert.notEqual(error.status, 0);
        assert.match(error.stderr, pattern);
        return true;
      },
    );
  };

  runSetupExpectFail({ COMFI_LOCALNET_RPC: 'https://api.devnet.solana.com' }, /outside loopback RPC URL/);
  runSetupExpectFail({ COMFI_LOCALNET_RPC: 'http://127.0.0.1:80' }, /port must be between 1024 and 65501/);
});
