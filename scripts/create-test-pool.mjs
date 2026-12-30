import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as anchor from '@coral-xyz/anchor';
import BN from 'bn.js';
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import {
  inspectProgramUpgradeAuthority,
  parseKeypairJson,
  parseLocalnetRpcUrl,
  readEnvVarFromDotEnv,
  readOptionalFileText,
  resolveBootstrapAdministrator,
  writeRestrictedKeypairFile,
} from './localnet-authority.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const valueOptions = new Set([
  'rpc-url',
  'program-id',
  'operation',
  'state-dir',
  'administrator',
  'wallet-address',
  'usdc-amount',
  'member-cap',
  'min-deposit',
  'obligation',
  'vote-threshold',
  'cycle-duration',
  'exec-mode',
]);
const booleanOptions = new Set(['test-existing-vault']);
const parsedArgs = new Map();
const parsedFlags = new Set();

for (let index = 2; index < process.argv.length; index += 1) {
  const token = process.argv[index];
  if (!token.startsWith('--')) {
    throw new Error(`Unsupported positional argument: '${token}'`);
  }
  const body = token.slice(2);
  const equalIndex = body.indexOf('=');
  if (equalIndex !== -1) {
    const name = body.slice(0, equalIndex);
    const value = body.slice(equalIndex + 1);
    if (!valueOptions.has(name)) {
      throw new Error(`Unsupported option: '--${name}'`);
    }
    if (value.trim().length === 0) {
      throw new Error(`Option '--${name}' requires a non-empty value.`);
    }
    parsedArgs.set(name, value);
    continue;
  }
  if (booleanOptions.has(body)) {
    parsedFlags.add(body);
    continue;
  }
  if (valueOptions.has(body)) {
    const nextValue = process.argv[index + 1];
    if (nextValue === undefined || nextValue.startsWith('--') || nextValue.trim().length === 0) {
      throw new Error(`Option '--${body}' requires a non-empty value.`);
    }
    parsedArgs.set(body, nextValue);
    index += 1;
    continue;
  }
  throw new Error(`Unsupported option: '${token}'`);
}

const argumentValue = (name) => parsedArgs.get(name);
const rpcUrl = parseLocalnetRpcUrl(argumentValue('rpc-url') ?? process.env.COMFI_LOCALNET_RPC ?? 'http://127.0.0.1:8899');
const programId = new PublicKey(argumentValue('program-id') ?? '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP');
const explicitStateDir = argumentValue('state-dir') ?? (process.env.COMFI_LOCALNET_STATE_DIR?.trim() || undefined);
const isIsolatedStateDir = Boolean(explicitStateDir);
const localnetDirectory = explicitStateDir ? resolve(explicitStateDir) : resolve(root, '.localnet');
const explicitAdministratorPath = argumentValue('administrator') ?? (process.env.COMFI_LOCALNET_ADMINISTRATOR?.trim() || undefined);
const statePath = resolve(localnetDirectory, 'state.json');
const publicOutputPath = isIsolatedStateDir ? resolve(localnetDirectory, 'localnet.json') : resolve(root, 'localnet.json');
const usdcDecimals = 6;
const oneUsdc = 10n ** BigInt(usdcDecimals);
const operation = argumentValue('operation') ?? process.env.COMFI_POOL_MODE ?? 'bootstrap';

const validOperations = ['bootstrap', 'initialize', 'fund-wallet', 'next'];
if (!validOperations.includes(operation)) {
  throw new Error(`Invalid operation: '${operation}'. Expected one of: ${validOperations.join(', ')}`);
}

// A public recipient is sufficient for a local faucet; wallet secrets stay in the browser.
const faucetRecipient = argumentValue('wallet-address');
const faucetAmount = argumentValue('usdc-amount') ?? '100';
if (faucetRecipient && operation !== 'fund-wallet') throw new Error('A faucet recipient is only allowed for fund-wallet.');
if (faucetRecipient && (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(faucetAmount) || Number(faucetAmount) <= 0 || Number(faucetAmount) > 10000)) throw new Error('Faucet amount must be greater than 0 and at most 10000 USDC with up to six decimals.');
const recipient = faucetRecipient ? new PublicKey(faucetRecipient) : undefined;

const connection = new Connection(rpcUrl, 'confirmed');

async function waitForConnection(conn, maxAttempts = 30, delayMs = 1000) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await conn.getLatestBlockhash('confirmed');
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      }
    }
  }
  throw lastError;
}

await waitForConnection(connection);
await mkdir(localnetDirectory, { recursive: true, mode: 0o700 });

async function readJson(path, fallback) {
  const raw = await readOptionalFileText(path);
  return raw === null ? fallback : JSON.parse(raw);
}
async function loadOrCreateKeypair(name, fallback) {
  const path = resolve(localnetDirectory, `${name}.json`);
  const raw = await readOptionalFileText(path);
  if (raw !== null) return parseKeypairJson(raw, path);
  const next = fallback ?? Keypair.generate();
  await writeRestrictedKeypairFile(path, next);
  return next;
}
async function fund(wallet) {
  if (await connection.getBalance(wallet.publicKey) >= LAMPORTS_PER_SOL) return;
  const signature = await connection.requestAirdrop(wallet.publicKey, 2 * LAMPORTS_PER_SOL);
  const latestBlockhash = await connection.getLatestBlockhash('confirmed');
  await connection.confirmTransaction({ signature, ...latestBlockhash }, 'confirmed');
}

const deployment = await inspectProgramUpgradeAuthority(connection, programId);
const idl = JSON.parse(await readFile(resolve(root, 'target/idl/comfi.json'), 'utf8'));
assert.equal(idl.address, programId.toBase58(), 'The built ComFi IDL must match the configured localnet program address.');
const readOnlyProgram = new anchor.Program(idl, { connection });
const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], programId);
let globalAccount = await readOnlyProgram.account.globalConfig.fetchNullable(global);
if (!globalAccount && (operation === 'next' || operation === 'fund-wallet')) {
  throw new Error('Localnet has not been initialized. Initialize the deployer before creating a pool.');
}

const wasInitialized = Boolean(globalAccount);
let expectedAuthority;
let authorityRole;
if (globalAccount) {
  expectedAuthority = globalAccount.administrator;
  authorityRole = 'GlobalConfig administrator';
} else {
  if (!deployment.upgradeAuthority) {
    throw new Error(`ComFi program ${programId.toBase58()} has no BPF upgrade authority (immutable) and cannot initialize GlobalConfig.`);
  }
  expectedAuthority = deployment.upgradeAuthority;
  authorityRole = 'program upgrade authority';
}

const configuredPayerPath = process.env.LOCALNET_PAYER_KEYPAIR?.trim()
  || (!isIsolatedStateDir ? await readEnvVarFromDotEnv(resolve(root, '.env'), 'LOCALNET_PAYER_KEYPAIR') : null);
const { keypair: administrator } = await resolveBootstrapAdministrator({
  expectedAuthority,
  authorityRole,
  stateDir: localnetDirectory,
  explicitAdministratorPath,
  configuredPayerPath,
  isIsolatedStateDir,
});

// This signer matches the development-only public key exposed by the mock wallet.
// It never leaves .localnet and is never emitted to a browser bundle.
const creator = await loadOrCreateKeypair('creator', Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 7)));
await fund(administrator);

const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(administrator), { commitment: 'confirmed' });
const program = new anchor.Program(idl, provider);
let state = await readJson(statePath, {});
if (!wasInitialized) {
  delete state.pool;
}
// A previous interrupted run may have initialized the global PDA before it
// wrote state.json. In that case, resume with its immutable mint and treasury.
let mint = globalAccount ? globalAccount.usdcMint : (state.mint ? new PublicKey(state.mint) : undefined);
if (!mint || !(await connection.getAccountInfo(mint))) mint = await createMint(connection, administrator, administrator.publicKey, null, usdcDecimals);
const treasury = globalAccount ? { address: globalAccount.treasuryUsdc } : await getOrCreateAssociatedTokenAccount(connection, administrator, mint, administrator.publicKey);

if (!globalAccount) {
  await program.methods
    .initializeGlobalConfig()
    .accounts({
      administrator: administrator.publicKey,
      usdcMint: mint,
      treasuryUsdc: treasury.address,
      global,
      programData: deployment.programData,
    })
    .rpc();
  globalAccount = await program.account.globalConfig.fetch(global);
  assert(globalAccount.administrator.equals(administrator.publicKey), 'Initialized GlobalConfig administrator must match the deployment authority.');
}
if (!globalAccount.usdcMint.equals(mint) || !globalAccount.treasuryUsdc.equals(treasury.address)) throw new Error('Existing GlobalConfig uses a different mint or treasury. Reset localnet and delete .localnet before retrying.');

const authorityMetadata = {
  administrator: administrator.publicKey.toBase58(),
  upgradeAuthority: deployment.upgradeAuthority ? deployment.upgradeAuthority.toBase58() : null,
};

if (operation === 'initialize') {
  state = wasInitialized ? { ...state, mint: mint.toBase58() } : { mint: mint.toBase58() };
  await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
  const output = { operation: 'initialize', rpcUrl, programId: programId.toBase58(), ...authorityMetadata, mint: mint.toBase58(), treasury: treasury.address.toBase58(), global: global.toBase58(), demoCreator: creator.publicKey.toBase58(), generatedAt: new Date().toISOString() };
  await writeFile(publicOutputPath, JSON.stringify(output, null, 2), 'utf8');
  console.log(JSON.stringify(output, null, 2));
  process.exit(0);
}

if (operation === 'fund-wallet' && recipient) {
  const [whole, fraction = ''] = faucetAmount.split('.');
  const amount = BigInt(whole) * oneUsdc + BigInt(fraction.padEnd(6, '0'));
  const recipientUsdc = await getOrCreateAssociatedTokenAccount(connection, administrator, mint, recipient);
  const signature = await mintTo(connection, administrator, mint, recipientUsdc.address, administrator, amount);
  console.log(JSON.stringify({ wallet: recipient.toBase58(), mint: mint.toBase58(), amount: amount.toString(), signature }));
  process.exit(0);
}

await fund(creator);
const creatorUsdc = await getOrCreateAssociatedTokenAccount(connection, creator, mint, creator.publicKey);
if ((await getAccount(connection, creatorUsdc.address)).amount < 1_000n * oneUsdc) await mintTo(connection, administrator, mint, creatorUsdc.address, administrator, 10_000n * oneUsdc);

if (operation === 'fund-wallet') {
  state = { ...state, mint: mint.toBase58() };
  await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
  const output = { operation, rpcUrl, programId: programId.toBase58(), ...authorityMetadata, mint: mint.toBase58(), global: global.toBase58(), demoCreator: creator.publicKey.toBase58(), demoCreatorUsdc: creatorUsdc.address.toBase58(), demoCreatorUsdcAmount: (await getAccount(connection, creatorUsdc.address)).amount.toString(), generatedAt: new Date().toISOString() };
  await writeFile(publicOutputPath, JSON.stringify(output, null, 2), 'utf8');
  console.log(JSON.stringify(output, null, 2));
  process.exit(0);
}

const poolId = operation === 'next' ? new BN(globalAccount.nextPoolId.toString()) : new BN(0);
const [pool] = PublicKey.findProgramAddressSync([Buffer.from('pool'), poolId.toArrayLike(Buffer, 'le', 8)], programId);
let poolAccount = await program.account.pool.fetchNullable(pool);
if (!poolAccount) {
  const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const associatedTokenProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const [vault] = PublicKey.findProgramAddressSync([pool.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], associatedTokenProgram);
  const [creatorMember] = PublicKey.findProgramAddressSync([Buffer.from('member'), pool.toBuffer(), creator.publicKey.toBuffer()], programId);
  const parsedCap = parseInt(argumentValue('member-cap') ?? process.env.COMFI_MEMBER_CAP ?? '24', 10);
  const parsedMinDeposit = BigInt(Math.floor(parseFloat(argumentValue('min-deposit') ?? process.env.COMFI_MIN_DEPOSIT ?? '10') * 1e6));
  const parsedObligation = BigInt(Math.floor(parseFloat(argumentValue('obligation') ?? process.env.COMFI_MEMBER_OBLIGATION ?? '10') * 1e6));
  const parsedThreshold = parseInt(argumentValue('vote-threshold') ?? process.env.COMFI_VOTE_THRESHOLD ?? '5001', 10);
  const parsedCycleDuration = parseInt(argumentValue('cycle-duration') ?? process.env.COMFI_CYCLE_DURATION ?? '2592000', 10);
  const parsedExecMode = argumentValue('exec-mode') ?? process.env.COMFI_EXEC_MODE ?? 'on_deadline';
  const execModeArg = parsedExecMode === 'threshold_met' ? { thresholdMet: {} } : { onDeadline: {} };

  const create = (vaultAddress) => program.methods.createPool({
    memberCap: parsedCap,
    minimumDeposit: new BN(parsedMinDeposit.toString()),
    memberObligationAmount: new BN(parsedObligation.toString()),
    initialDeposit: new BN(20n * oneUsdc),
    enrollmentFee: new BN(1n * oneUsdc),
    voteThreshold: parsedThreshold,
    votingPeriodSeconds: new BN(604800),
    timelockSeconds: new BN(86400),
    cycleDurationSeconds: new BN(parsedCycleDuration),
    creatorAliasHash: Array(32).fill(0),
    creatorEncryptionPublicKey: Array(32).fill(0),
    closureTiming: null, testingEnabled: true,
    spenderLimitDeadlineCycles: new BN(1),
    withdrawalDeadlineCycles: new BN(1),
    configModificationDeadlineCycles: new BN(2),
    spenderLimitExecutionMode: execModeArg,
    withdrawalExecutionMode: execModeArg,
    configModificationExecutionMode: execModeArg,
  }).accounts({ creator: creator.publicKey, global, creatorUsdc: creatorUsdc.address, treasuryUsdc: treasury.address, pool, vault: vaultAddress, usdcMint: mint, creatorMember }).signers([creator]).rpc();
  if (parsedFlags.has('test-existing-vault')) {
    const existing = await getOrCreateAssociatedTokenAccount(connection, administrator, mint, pool, true);
    assert(existing.address.equals(vault));
    await assert.rejects(create(creatorUsdc.address), error => error.error?.errorCode?.code === 'ConstraintTokenOwner');
    assert.equal(await program.account.pool.fetchNullable(pool), null);
  }
  await create(vault);
  poolAccount = await program.account.pool.fetch(pool);
  assert(poolAccount.vault.equals(vault));
}
state = { mint: mint.toBase58(), pool: pool.toBase58() };
await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
const output = { operation, rpcUrl, programId: programId.toBase58(), ...authorityMetadata, mint: mint.toBase58(), treasury: treasury.address.toBase58(), global: global.toBase58(), pool: pool.toBase58(), demoCreator: creator.publicKey.toBase58(), poolMemberCount: poolAccount.memberCount, generatedAt: new Date().toISOString() };
await writeFile(publicOutputPath, JSON.stringify(output, null, 2), 'utf8');
console.log(JSON.stringify(output, null, 2));
