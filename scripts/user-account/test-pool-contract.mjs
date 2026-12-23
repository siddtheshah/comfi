import { indexNewProposals } from '../../apps/shared/rollover-inventory.ts'
// Exercise the ordinary ComFi binary on an isolated localnet, including the
// ExecuteSpenderLimit account validator whose stack usage is checked at build.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as anchor from '@coral-xyz/anchor';
import BN from 'bn.js';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';
import { requireTestRpc } from './client.mjs';
import { confirmWalletTransaction } from '../../apps/web/src/transaction-confirmation.ts';

let rawRpcUrl;
let allowDevnet = false;
let enrollmentOnly = false;
let administratorPath;
let creatorPath;
for (const arg of process.argv.slice(2)) {
  if (arg === '--enrollment-only') { enrollmentOnly = true; continue; }
  if (arg === '--allow-devnet') { allowDevnet = true; continue; }
  if (arg.startsWith('--rpc-url=')) { rawRpcUrl = arg.slice('--rpc-url='.length); continue; }
  if (arg.startsWith('--administrator=')) { administratorPath = arg.slice('--administrator='.length); continue; }
  if (arg.startsWith('--creator=')) { creatorPath = arg.slice('--creator='.length); continue; }
  if (!arg.startsWith('--') && !rawRpcUrl) { rawRpcUrl = arg; continue; }
  throw new Error(`Unsupported argument: ${arg}`);
}
const rpcUrl = requireTestRpc(rawRpcUrl, { allowDevnet: allowDevnet && !enrollmentOnly });
const connection = new Connection(rpcUrl, 'confirmed');
const loadKeypair = async path => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(path, 'utf8'))));
const keypair = async name => {
  if (name === 'administrator' && administratorPath) return loadKeypair(administratorPath);
  if (name === 'creator' && creatorPath) return loadKeypair(creatorPath);
  assert(process.env.COMFI_LOCALNET_STATE_DIR, 'An isolated fixture directory or explicit keypair paths are required');
  return loadKeypair(resolve(process.env.COMFI_LOCALNET_STATE_DIR, `${name}.json`));
};
const administrator = await keypair('administrator'), creator = await keypair('creator');
const program = new anchor.Program(JSON.parse(await readFile('target/idl/comfi.json', 'utf8')), new anchor.AnchorProvider(connection, new anchor.Wallet(creator), { commitment: 'confirmed' }));
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const text = value => Buffer.from(value), number = value => new BN(value).toArrayLike(Buffer, 'le', 8);
const global = pda(text('global')), config = await program.account.globalConfig.fetch(global);
if (allowDevnet) {
  if (await connection.getBalance(creator.publicKey, 'confirmed') < 100_000_000) {
    const latest = await connection.getLatestBlockhash('confirmed');
    const fundTx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: administrator.publicKey,
      toPubkey: creator.publicKey,
      lamports: 150_000_000,
    }));
    fundTx.recentBlockhash = latest.blockhash;
    fundTx.feePayer = administrator.publicKey;
    fundTx.sign(administrator);
    await confirmWalletTransaction(connection, await connection.sendRawTransaction(fundTx.serialize(), { preflightCommitment: 'confirmed' }), latest);
  }
} else {
  const latest = await connection.getLatestBlockhash('confirmed');
  await confirmWalletTransaction(connection, await connection.requestAirdrop(creator.publicKey, 2_000_000_000), latest);
}
const source = await getOrCreateAssociatedTokenAccount(connection, administrator, config.usdcMint, creator.publicKey);
await mintTo(connection, administrator, config.usdcMint, source.address, administrator, 100_000_000n);
const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
async function createPool(initialDeposit, cycleDuration = 15) {
  const { nextPoolId } = await program.account.globalConfig.fetch(global);
  const pool = pda(text('pool'), number(nextPoolId));
  const member = pda(text('member'), pool.toBuffer(), creator.publicKey.toBuffer());
  const vault = PublicKey.findProgramAddressSync([pool.toBuffer(), tokenProgram.toBuffer(), config.usdcMint.toBuffer()], associated)[0];
  await program.methods.createPool({
    memberCap: 3, minimumDeposit: new BN(enrollmentOnly ? 0 : 1_000_000), memberObligationAmount: new BN(10_000_000), initialDeposit: new BN(initialDeposit), enrollmentFee: new BN(1_000_000),
    voteThreshold: 5001, votingPeriodSeconds: new BN(cycleDuration), timelockSeconds: new BN(0), cycleDurationSeconds: new BN(cycleDuration),
    creatorAliasHash: Array(32).fill(0), creatorEncryptionPublicKey: Array(32).fill(0), testingEnabled: false,
    spenderLimitDeadlineCycles: new BN(1), withdrawalDeadlineCycles: new BN(1), configModificationDeadlineCycles: new BN(2),
    spenderLimitExecutionMode: { thresholdMet: {} }, withdrawalExecutionMode: enrollmentOnly ? { thresholdMet: {} } : { onDeadline: {} }, configModificationExecutionMode: { onDeadline: {} },
  }).accounts({ creator: creator.publicKey, global, creatorUsdc: source.address, treasuryUsdc: config.treasuryUsdc, pool, vault, usdcMint: config.usdcMint, creatorMember: member }).rpc();
  return { pool, member, vault };
}
function deposit({ pool, member, vault }, amount) {
  return program.methods.deposit(new BN(amount)).accounts({ memberWallet: creator.publicKey, global, pool, member, sourceUsdc: source.address, vault }).rpc();
}
const { pool, member, vault } = await createPool(20_000_000, enrollmentOnly ? 20 : 15);
// The member pays the network fee. No quote signer, receipt, or token CPI is needed.
const unchanged = [pool, vault, config.treasuryUsdc, source.address];
const beforeAlias = await connection.getMultipleAccountsInfo(unchanged);
const alias = Array(32).fill(7);
const setAlias = wallet => program.methods.setAlias(alias, Array(32).fill(8))
  .accounts({ memberWallet: wallet, member, pool });
await assert.rejects(setAlias(administrator.publicKey).signers([administrator]).rpc(), /ConstraintSeeds|Unauthorized/);
const signature = await setAlias(creator.publicKey).rpc();
const confirmed = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
assert.equal(confirmed.transaction.message.accountKeys[0].toBase58(), creator.publicKey.toBase58());
assert.equal(confirmed.meta.preBalances[0] - confirmed.meta.postBalances[0], confirmed.meta.fee);
assert.deepEqual((await program.account.member.fetch(member)).aliasHash, alias);
assert.deepEqual(await connection.getMultipleAccountsInfo(unchanged), beforeAlias);
console.log('Member-funded alias update preserved pool and token accounts.');
if (enrollmentOnly) {
  const { testEnrollment } = await import('./test-enrollment.mjs');
  await testEnrollment({ program, administrator, creator, global, pool, member, vault, mint: config.usdcMint, roll, deposit, createPool, pda, number });
  console.log('Sponsored enrollment checks passed.');
  process.exit(0);
}
const proposal = pda(text('proposal'), pool.toBuffer(), number(0));
await program.methods.createProposal({ setSpenderLimit: { member, cap: new BN(5_000_000) } }).accounts({ proposerWallet: creator.publicKey, pool, proposer: member, proposal }).rpc();
const cycleAddress = cycle => pda(text('cycle'), pool.toBuffer(), member.toBuffer(), number(cycle));
const execute = cycle => program.methods.executeSpenderLimit().accounts({ executor: creator.publicKey, pool, proposal, spenderMember: member, spenderCycle: cycleAddress(cycle) }).rpc();
await assert.rejects(() => execute(0), /ProposalNotExecutable/);
assert.equal(await connection.getAccountInfo(cycleAddress(0)), null, 'Rejected execution must not leave an initialized cycle');
async function roll({ pool, member }, proposals = []) {
  const state = await program.account.pool.fetch(pool);
  const boundary = Number(state.cycleStartedAt) + Number(state.cycleDurationSeconds);
  const deadline = Date.now() + (allowDevnet ? 90_000 : 30_000);
  while (Date.now() < deadline) {
    const time = await connection.getBlockTime(await connection.getSlot('confirmed'));
    if (time !== null && time >= boundary) {
      const cycleElectorate = pda(text('cycle-electorate'), pool.toBuffer(), number(state.currentCycle));
      await indexNewProposals(program, pool, state.nextProposalId, creator);
      const progress = pda(text('rollover'), pool.toBuffer());
      const vaultBalance = new BN((await connection.getTokenAccountBalance(state.vault)).value.amount);
      const available = BN.max(new BN(0), vaultBalance.sub(state.totalNonConferredCapital));
      const spendable = state.fundedMemberCount ? BN.min(available, state.totalConferredCapital) : new BN(0);
      await program.methods.rollCycle().accounts({ pool, cranker: creator.publicKey, cycleElectorate, progress, vault: state.vault })
        .remainingAccounts([member, ...proposals].map(pubkey => ({ pubkey, isSigner: false, isWritable: true }))).rpc();
      const recorded = await program.account.rolloverProgress.fetch(progress);
      assert(recorded.pool.equals(pool));
      assert(recorded.spendable.eq(spendable));
      assert(recorded.lastCompletedCycle.eq(state.currentCycle));
      assert(recorded.upperBound.eq(state.nextProposalId));
      assert.equal(recorded.fundedMembers, state.fundedMemberCount);
      assert.equal(recorded.active, false);
      assert(recorded.lastRebatePaid.isZero());
      const snapshot = (await program.account.cycleElectorate.fetch(cycleElectorate)).electorate;
      const governanceVoters = state.votingMaturationCycles.isZero() && state.votingMemberCount === 0
        ? state.fundedMemberCount : state.votingMemberCount;
      assert.equal(snapshot.governanceVoters, governanceVoters);
      assert.equal(snapshot.closureVoters, state.fundedMemberCount || state.memberCount);
      return cycleElectorate;
    }
    await new Promise(resolve => setTimeout(resolve, allowDevnet ? 1500 : 500));
  }
  throw new Error('Cycle boundary did not arrive');
}
await roll({ pool, member });
const receipt = pda(text('vote'), proposal.toBuffer(), member.toBuffer());
await program.methods.vote(true).accounts({ voterWallet: creator.publicKey, pool, proposal, voter: member, receipt }).rpc();
await program.methods.finalizeProposal().accounts({ pool, proposal }).rpc();
await assert.rejects(() => execute(1), /ExecutionCycleNotReached/);
await deposit({ pool, member, vault }, 10_000_000);
await roll({ pool, member });
await execute(2);
const cycle = await program.account.spenderCycle.fetch(cycleAddress(2));
assert(cycle.pool.equals(pool)); assert(cycle.member.equals(member));
assert.equal(cycle.cap.toString(), '5000000'); assert.equal(cycle.cycle.toString(), '2'); assert.equal(cycle.spent.toString(), '0');
assert.deepEqual((await program.account.proposal.fetch(proposal)).state, { executed: {} });

const spendAmount = 1_000_000n;
const beforeSpend = await program.account.pool.fetch(pool);
const recipientBeforeSpend = BigInt((await connection.getTokenAccountBalance(source.address)).value.amount);
const vaultBeforeSpend = BigInt((await connection.getTokenAccountBalance(vault)).value.amount);
const request = pda(text('request'), pool.toBuffer(), number(beforeSpend.nextRequestId));
await program.methods.requestWithdrawal({
  recipient: source.address, amount: new BN(spendAmount.toString()), justificationHash: Array(32).fill(0), requiresProposal: false,
}).accounts({ memberWallet: creator.publicKey, pool, member, request }).rpc();
await program.methods.spend().accounts({
  executor: creator.publicKey, global, pool, request, executorMember: member, requesterMember: member,
  spenderCycle: cycleAddress(2), vault, recipientUsdc: source.address, proposal: null,
}).rpc();
const memberAfterSpend = await program.account.member.fetch(member);
assert.equal(memberAfterSpend.totalWithdrawn.toString(), spendAmount.toString());
assert.equal(memberAfterSpend.cumulativeBenefitReceived.toString(), '0');
assert.equal((await program.account.pool.fetch(pool)).cumulativeBenefitPerMember.toString(), beforeSpend.cumulativeBenefitPerMember.toString());
assert.equal((await program.account.spenderCycle.fetch(cycleAddress(2))).spent.toString(), spendAmount.toString());
assert.equal(BigInt((await connection.getTokenAccountBalance(source.address)).value.amount), recipientBeforeSpend + spendAmount);
assert.equal(BigInt((await connection.getTokenAccountBalance(vault)).value.amount), vaultBeforeSpend - spendAmount);
assert.deepEqual((await program.account.withdrawalRequest.fetch(request)).status, { spent: {} });
console.log('ComFi ordinary-build localnet: capped token transfer tracks withdrawal and preserves the spender’s benefit balance.');

await assert.rejects(() => execute(2), /ProposalNotExecutable/);
console.log('ComFi ordinary-build localnet: pool, proposal, vote, two real cycle rolls, spender-limit execution, and 3 rejection/rollback checks passed.');

const partial = await createPool(4_000_000, 10);
assert.equal((await program.account.member.fetch(partial.member)).surplusAmount.toString(), '4000000');
assert.equal((await program.account.pool.fetch(partial.pool)).totalNonConferredCapital.toString(), '4000000');
await deposit(partial, 6_000_000);
await assert.rejects(() => deposit(partial, 1), /OverfundingCapExceeded/);
assert.equal((await connection.getTokenAccountBalance(partial.vault)).value.amount, '10000000');

await roll(partial);
const funded = await program.account.member.fetch(partial.member);
assert.equal(funded.isFunded, true);
assert.equal(funded.surplusAmount.toString(), '0');
const firstRollover = await program.account.pool.fetch(partial.pool);
assert.equal(firstRollover.totalNonConferredCapital.toString(), '0');
assert.equal(firstRollover.totalConferredCapital.toString(), '10000000');

await deposit(partial, 10_000_000);
await roll(partial);
const closeProposal = pda(text('proposal'), partial.pool.toBuffer(), number(0));
await program.methods.createProposal({ closePool: {} }).accounts({
  proposerWallet: creator.publicKey, pool: partial.pool, proposer: partial.member, proposal: closeProposal,
}).rpc();
const manualProposal = pda(text('proposal'), partial.pool.toBuffer(), number(1));
await program.methods.createProposal({ setSpenderLimit: { member: partial.member, cap: new BN(5_000_000) } }).accounts({
  proposerWallet: creator.publicKey, pool: partial.pool, proposer: partial.member, proposal: manualProposal,
}).rpc();
await deposit(partial, 10_000_000);
await roll(partial);
for (const pendingProposal of [closeProposal, manualProposal]) {
  const pendingReceipt = pda(text('vote'), pendingProposal.toBuffer(), partial.member.toBuffer());
  await program.methods.vote(true).accounts({
    voterWallet: creator.publicKey, pool: partial.pool, proposal: pendingProposal, voter: partial.member, receipt: pendingReceipt,
  }).rpc();
}
await deposit(partial, 10_000_000);
const deadlineElectorate = await roll(partial, [closeProposal]);
const finalizeManually = () => program.methods.finalizeProposal().accounts({ pool: partial.pool, proposal: manualProposal });
await assert.rejects(() => finalizeManually().rpc(), /InvalidCycleElectorate/);
await finalizeManually().remainingAccounts([{ pubkey: deadlineElectorate, isSigner: false, isWritable: false }]).rpc();
assert.deepEqual((await program.account.proposal.fetch(manualProposal)).state, { executable: {} });
const closePartialPool = () => program.methods.executeClosePool().accounts({
  caller: creator.publicKey, global, pool: partial.pool, proposal: closeProposal, vault: partial.vault,
}).rpc();
await closePartialPool();
await assert.rejects(closePartialPool, /PoolIsClosing/);
const closing = await program.account.pool.fetch(partial.pool);
assert.equal(closing.closingNonConferredBasis.toString(), '0');
assert.equal(closing.closingConferredPoolCapital.toString(), '40000000');

const beforeClaim = BigInt((await connection.getTokenAccountBalance(source.address)).value.amount);
await program.methods.tallyClosureClaims().accounts({ pool: partial.pool, vault: partial.vault })
  .remainingAccounts([{ pubkey: partial.member, isSigner: false, isWritable: false }]).rpc();
await program.methods.claimClosureRefund().accounts({
  memberWallet: creator.publicKey, global, pool: partial.pool, member: partial.member, vault: partial.vault, memberUsdc: source.address,
}).rpc();
const afterClaim = BigInt((await connection.getTokenAccountBalance(source.address)).value.amount);
assert.equal(afterClaim - beforeClaim, 40_000_000n);
assert.equal((await connection.getTokenAccountBalance(partial.vault)).value.amount, '0');
console.log('ComFi ordinary-build localnet: partial creator deposit, exact top-up, rollover and closure transfer passed.');
