import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import BN from 'bn.js';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createMint, getAccount, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';
import {
  accountAddresses, approvalExpiry, authenticator, creationTransaction, fetchUserAccount,
  hex, newCredential, profileTransaction,
} from '../../apps/web/src/user-account.ts';
import { requireLocalnet } from '../user-account/client.mjs';

const [, , endpoint, testDir] = process.argv;
const rpc = requireLocalnet(endpoint);
const connection = new Connection(rpc, 'confirmed');
const payerFile = join(testDir, 'payer.json');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(payerFile, 'utf8'))));
const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: 'confirmed' });
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const sourceDir = join(testDir, 'source/target');
const idl = async name => JSON.parse(await readFile(join(sourceDir, 'idl', `${name}.json`), 'utf8'));
const comfi = new anchor.Program(await idl('comfi'), provider);
const userAccount = new anchor.Program(await idl('user_account'), provider);
const userProgram = userAccount.programId;
const pda = (id, ...seeds) => PublicKey.findProgramAddressSync(seeds, id)[0];
const number = n => new BN(n);
const digest = value => createHash('sha256').update(value).digest();

async function readAccount(address) {
  const account = await connection.getAccountInfo(address);
  assert(account, `Missing account: ${address}`);
  return account;
}

async function installPrograms(phase, initial = false) {
  for (const [name, id] of [['comfi', comfi.programId], ['user_account', userProgram]]) {
    const programData = pda(loader, id.toBuffer());
    const binaryPath = join(testDir, phase, `${name}.so`);
    const previous = initial ? undefined : (await readAccount(programData)).data.readBigUInt64LE(4);
    const selector = initial ? join(sourceDir, 'deploy', `${name}-keypair.json`) : id.toBase58();
    const args = ['--url', rpc, '--keypair', payerFile, 'program', 'deploy', '--use-rpc', '--program-id', selector];
    if (initial) args.push('--max-len', '1200000');
    execFileSync('solana', [...args, binaryPath], { stdio: 'inherit' });

    const program = await readAccount(id);
    const deployed = await readAccount(programData);
    const binary = await readFile(binaryPath);
    assert(program.executable && program.owner.equals(loader) && deployed.owner.equals(loader));
    assert.equal(program.data.readUInt32LE(), 2);
    assert.equal(deployed.data.readUInt32LE(), 3);
    assert.deepEqual(program.data.subarray(4, 36), programData.toBuffer());
    assert.equal(deployed.data[12], 1);
    assert.deepEqual(deployed.data.subarray(13, 45), payer.publicKey.toBuffer());
    assert.deepEqual(digest(deployed.data.subarray(45, 45 + binary.length)), digest(binary), 'Deployed code must match the intended artifact');
    const slot = deployed.data.readBigUInt64LE(4);
    if (previous !== undefined) assert(slot > previous, 'ProgramData slot must advance on upgrade');
    const deadline = Date.now() + 30_000;
    while (BigInt(await connection.getSlot('confirmed')) <= slot + 1n) {
      assert(Date.now() < deadline, `Timed out waiting for ${name} activation`);
      await delay(250);
    }
  }
}

const send = transaction => sendAndConfirmTransaction(connection, transaction, [payer], { commitment: 'confirmed' });
const localInstruction = (programId, name, keys) => new TransactionInstruction({
  programId, keys, data: digest(`global:${name}`).subarray(0, 8),
});
const readonly = pubkey => ({ pubkey, isWritable: false, isSigner: false });
async function probe(program, state, expected) {
  const transaction = new Transaction().add(localInstruction(program, 'upgrade_probe', [readonly(state)]));
  if (expected instanceof RegExp) {
    transaction.feePayer = payer.publicKey;
    const { value } = await connection.simulateTransaction(transaction);
    assert(value.err, 'Expected the upgrade probe to fail');
    assert.match(value.logs.join('\n'), expected);
    return;
  }
  const signature = await send(transaction);
  const confirmed = await connection.getTransaction(signature, { commitment: 'confirmed' });
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(expected);
  assert(confirmed?.meta?.logMessages.includes(`Program return: ${program} ${result.toString('base64')}`),
    'Probe must return the expected on-chain value');
}

function migrate(program, state) {
  return send(new Transaction().add(localInstruction(program, 'migrate_upgrade_fixture', [
    { pubkey: payer.publicKey, isWritable: true, isSigner: true },
    { pubkey: state, isWritable: true, isSigner: false },
    readonly(SystemProgram.programId),
  ])));
}

await installPrograms('baseline', true);

const global = pda(comfi.programId, Buffer.from('global'));
const mint = await createMint(connection, payer, payer.publicKey, null, 6);
const creator = payer.publicKey;
const treasury = await getOrCreateAssociatedTokenAccount(connection, payer, mint, Keypair.generate().publicKey);
const source = await getOrCreateAssociatedTokenAccount(connection, payer, mint, creator);
await mintTo(connection, payer, mint, source.address, payer, 100_000_000n);
await comfi.methods.initializeGlobalConfig(creator).accounts({
  administrator: creator, global, usdcMint: mint, treasuryUsdc: treasury.address,
  programData: pda(loader, comfi.programId.toBuffer()),
}).rpc();

async function createPool(id) {
  const pool = pda(comfi.programId, Buffer.from('pool'), number(id).toArrayLike(Buffer, 'le', 8));
  const member = pda(comfi.programId, Buffer.from('member'), pool.toBuffer(), creator.toBuffer());
  const vault = getAssociatedTokenAddressSync(mint, pool, true);
  await comfi.methods.createPool({
    memberCap: 3, minimumDeposit: number(1_000_000), memberObligationAmount: number(10_000_000),
    initialDeposit: number(10_000_000), enrollmentFee: number(1_000_000),
    voteThreshold: 5001, votingPeriodSeconds: number(3600), timelockSeconds: number(0), cycleDurationSeconds: number(3600),
    actionAllowancePerCycle: number(5_000_000), maxSponsoredActionCharge: number(1_000_000),
    creatorAliasHash: Array(32).fill(0), creatorEncryptionPublicKey: Array(32).fill(0), testingEnabled: false,
    spenderLimitDeadlineCycles: number(1), withdrawalDeadlineCycles: number(1), configModificationDeadlineCycles: number(2),
    spenderLimitExecutionMode: { thresholdMet: {} }, withdrawalExecutionMode: { onDeadline: {} },
    configModificationExecutionMode: { onDeadline: {} },
  }).accounts({ creator, global, creatorUsdc: source.address, treasuryUsdc: treasury.address, pool, vault, usdcMint: mint, creatorMember: member }).rpc();
  return { pool, member, vault };
}
const { pool, member, vault } = await createPool(0);
const deposit = () => comfi.methods.deposit(number(1_000_000)).accounts({
  memberWallet: creator, global, pool, member, sourceUsdc: source.address, vault,
}).rpc();

const auth = await authenticator(await newCredential(creator));
const { user, walletLink, passkey } = await accountAddresses(auth, creator);
await send(await creationTransaction(auth, creator, await approvalExpiry(connection)));
let profile = await fetchUserAccount(connection, auth, creator);
assert(profile && profile.nextSequence === 1n);
async function updateProfile(label) {
  const reference = digest(label);
  await send(await profileTransaction(auth, creator, profile, reference, await approvalExpiry(connection)));
  profile = { ...profile, nextSequence: profile.nextSequence + 1n, profileReference: hex(reference) };
}

const records = [[comfi.programId, pool], [userProgram, user]];
const related = [global, member, vault, walletLink, passkey];
const snapshots = addresses => Promise.all(addresses.map(readAccount));
const initialState = await snapshots([pool, user, ...related]);
for (const [program, state] of records) await probe(program, state, /InstructionFallbackNotFound/);

await installPrograms('instruction');
assert.deepEqual(await snapshots([pool, user, ...related]), initialState, 'Adding instructions must leave existing accounts intact');
await probe(comfi.programId, pool, 0n);
await probe(userProgram, user, 1n);
await deposit();
await updateProfile('instruction upgrade');
assert.deepEqual(await fetchUserAccount(connection, auth, creator), profile);

await installPrograms('baseline');
for (const [program, state] of records) await probe(program, state, /InstructionFallbackNotFound/);
assert.deepEqual(await fetchUserAccount(connection, auth, creator), profile, 'Rolling back the binary must preserve committed profile updates');
await deposit();
await updateProfile('instruction rollback');
assert.deepEqual(await fetchUserAccount(connection, auth, creator), profile);
assert.equal((await getAccount(connection, vault)).amount, 12_000_000n);
console.log('Instruction upgrade and rollback preserved both programs and existing state.');

const beforeMigration = await snapshots([pool, user, ...related]);
const poolBefore = await comfi.account.pool.fetch(pool);
await installPrograms('field');
assert.deepEqual(await snapshots([pool, user, ...related]), beforeMigration, 'Deploying code does not migrate account data');
for (const [program, state] of records) {
  await probe(program, state, /AccountSize|AccountDidNotDeserialize/);
  await assert.rejects(() => migrate(program, creator), /ConstraintOwner/);
  await migrate(program, state);
  await probe(program, state, 42n);
}

const migrated = await snapshots([pool, user]);
for (const [index, account] of migrated.entries()) {
  assert(account.owner.equals(beforeMigration[index].owner));
  assert.equal(account.data.length, beforeMigration[index].data.length + 8);
  assert(account.lamports >= await connection.getMinimumBalanceForRentExemption(account.data.length));
}
assert.deepEqual(await comfi.account.pool.fetch(pool), poolBefore, 'Migration must preserve all original pool fields');
assert.deepEqual(migrated[1].data.subarray(0, beforeMigration[1].data.length), beforeMigration[1].data,
  'Migration must preserve all original UserAccount fields');
assert.deepEqual(await snapshots(related), beforeMigration.slice(2), 'Migration must preserve member, vault and authenticator links');
for (const [program, state] of records) await migrate(program, state);
assert.deepEqual(await snapshots([pool, user]), migrated, 'Repeating migration must leave data and rent unchanged');

// Drive the original instructions against the new layouts. The existing web
// reader deliberately requires exactly the v1 length, so use the already-known
// profile state for signing and verify the stored fields in the upgraded record.
await assert.rejects(() => fetchUserAccount(connection, auth, creator), /Unsupported UserAccount layout/);
await deposit();
await updateProfile('field migration');
const userAfter = await userAccount.account.userAccount.fetch(user);
assert.equal(BigInt(userAfter.nextSequence.toString()), profile.nextSequence);
assert.equal(hex(Uint8Array.from(userAfter.profileReference)), profile.profileReference);
assert.equal((await comfi.account.member.fetch(member)).depositedTotal.toString(), '13000000');
const vaultAfter = await getAccount(connection, vault);
assert(vaultAfter.owner.equals(pool));
assert.equal(vaultAfter.amount, 13_000_000n);
await probe(comfi.programId, pool, 42n);
await probe(userProgram, user, 42n);

const newPool = await createPool(1);
const newAuth = await authenticator(await newCredential(creator));
const newAddresses = await accountAddresses(newAuth, creator);
await send(await creationTransaction(newAuth, creator, await approvalExpiry(connection)));
await probe(comfi.programId, newPool.pool, 42n);
await probe(userProgram, newAddresses.user, 42n);
console.log('Field upgrade preserved both PDAs, vault, membership and links. Migration and original instructions passed.');
