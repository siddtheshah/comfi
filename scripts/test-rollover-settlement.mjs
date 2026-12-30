// Isolated testing-enabled localnet. Only the production roll_cycle instruction
// performs boundary work; the test setting removes the wall-clock wait.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountInstruction, createMintToInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { requireLocalnet } from './user-account/client.mjs'
import { prepareRollover, finishWithdrawalOutcomes } from '../apps/shared/rollover-inventory.ts'

const rpc = new Connection(requireLocalnet(process.argv[2]), 'confirmed')
const fixtures = process.env.COMFI_LOCALNET_STATE_DIR
assert(fixtures, 'Supply COMFI_LOCALNET_STATE_DIR for an isolated localnet')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const admin = Keypair.fromSecretKey(Uint8Array.from(await json(resolve(fixtures, 'administrator.json'))))
const idl = await json('target/idl/comfi.json')
const client = signer => new anchor.Program(idl, new anchor.AnchorProvider(rpc, new anchor.Wallet(signer), {
  commitment: 'confirmed', preflightCommitment: 'confirmed',
}))
const program = client(admin)
const pda = (seed, ...keys) => PublicKey.findProgramAddressSync(
  [Buffer.from(seed), ...keys.map(key => BN.isBN(key) ? key.toArrayLike(Buffer, 'le', 8) : key.toBuffer())],
  program.programId,
)[0]
const global = pda('global')
const { usdcMint: mint, treasuryUsdc } = await program.account.globalConfig.fetch(global)
const meta = (pubkey, isWritable = true) => ({ pubkey, isWritable, isSigner: false })
const balance = async address => BigInt((await rpc.getTokenAccountBalance(address)).value.amount)
const zeros = Array(32).fill(0)
const amount = value => new BN(String(value))
const obligation = 10_000_000n
const cap = 1_250_000n
const rate = 250_000n
const settings = {
  memberObligationAmount: amount(obligation), voteThreshold: 5001, cycleDurationSeconds: new BN(60),
  spenderLimitDeadlineCycles: new BN(1), withdrawalDeadlineCycles: new BN(1), configModificationDeadlineCycles: new BN(1),
  spenderLimitExecutionMode: { onDeadline: {} }, withdrawalExecutionMode: { onDeadline: {} },
  configModificationExecutionMode: { onDeadline: {} },
}

const wallets = Array.from({ length: 6 }, () => Keypair.generate())
const [founder, voter, requester, recipient, first, last] = wallets
const begin = client(first)
const complete = client(last)
const ata = signer => getAssociatedTokenAddressSync(mint, signer.publicKey)
await program.provider.sendAndConfirm(new Transaction().add(...wallets.map(({ publicKey }) =>
  SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: publicKey, lamports: 300_000_000 }))))
const funding = new Transaction()
for (const signer of wallets) {
  funding.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata(signer), signer.publicKey, mint))
  if ([founder, requester, voter].includes(signer)) {
    funding.add(createMintToInstruction(mint, ata(signer), admin.publicKey, 500_000_000n))
  }
}
await program.provider.sendAndConfirm(funding)

async function run(split, affordable) {
  const { nextPoolId } = await program.account.globalConfig.fetch(global)
  const pool = pda('pool', nextPoolId)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const member = signer => pda('member', pool, signer.publicKey)
  const progress = pda('rollover', pool)
  const state = () => program.account.pool.fetch(pool)
  const read = () => program.account.rolloverProgress.fetch(progress)
  const allowance = cycle => pda('cycle', pool, member(requester), new BN(cycle))
  await program.methods.createPool({
    ...settings, memberCap: 3, minimumDeposit: new BN(1_000_000), initialDeposit: amount(obligation),
    enrollmentFee: new BN(1_000_000), votingPeriodSeconds: new BN(60), timelockSeconds: new BN(0),
    creatorAliasHash: zeros, creatorEncryptionPublicKey: zeros, closureTiming: null, testingEnabled: true,
  }).accounts({
    global, pool, vault, usdcMint: mint, creator: founder.publicKey, creatorMember: member(founder),
    creatorUsdc: ata(founder), treasuryUsdc,
  }).signers([founder]).rpc()
  assert.equal((await state()).testingEnabled, true, 'Use the local testing build')
  const poolSol = await rpc.getBalance(pool)
  const propose = async action => {
    const proposal = pda('proposal', pool, (await state()).nextProposalId)
    await program.methods.createProposal(action).accounts({
      pool, proposal, proposer: member(founder), proposerWallet: founder.publicKey,
    }).signers([founder]).rpc()
    return proposal
  }
  const vote = async (proposal, signer) => {
    const voter = member(signer)
    await program.methods.vote(true).accounts({
      pool, proposal, voter, voterWallet: signer.publicKey, receipt: pda('vote', proposal, voter),
    }).signers([signer]).rpc()
  }
  const request = async (value, requiresProposal) => {
    const request = pda('request', pool, (await state()).nextRequestId)
    await program.methods.requestWithdrawal({
      recipient: ata(requiresProposal ? recipient : requester), amount: amount(value), justificationHash: zeros, requiresProposal,
    }).accounts({ request, pool, member: member(requester), memberWallet: requester.publicKey }).signers([requester]).rpc()
    return request
  }
  const deposit = async members => {
    const tx = new Transaction()
    for (const signer of members) tx.add(await program.methods.deposit(amount(obligation)).accounts({
      global, pool, vault, member: member(signer), memberWallet: signer.publicKey, sourceUsdc: ata(signer),
    }).instruction())
    await program.provider.sendAndConfirm(tx, members)
  }
  const roster = [requester, voter, founder]
  const roll = async (cycle, expectedOperations, rebate, payment = 0n) => {
    await deposit(cycle < 3 ? [founder] : roster)
    const before = await state()
    assert(before.currentCycle.eqn(cycle))
    const snapshots = () => Promise.all([ata(first), ata(last), ata(recipient), vault].map(balance))
    const [firstBefore, lastBefore, recipientBefore, vaultBefore] = await snapshots()
    const starterSol = await rpc.getBalance(first.publicKey)
    const signatures = await prepareRollover(begin, pool, before, first)
    const prepared = await read()
    assert.equal(await balance(ata(recipient)) - recipientBefore, payment)
    assert.equal(await balance(ata(first)), firstBefore)
    if (cycle >= 3) {
      assert(prepared.plannedOperations.eqn(expectedOperations))
      assert(prepared.reservedRebate.eq(amount(rebate)))
    }
    const batch = (wallet, members, retry = false) => client(wallet).methods.rollCycle().accounts({
      pool, vault, progress, cranker: wallet.publicKey, cycleElectorate: pda('cycle-electorate', pool, before.currentCycle),
    }).remainingAccounts(members.map(signer => meta(member(signer))))
      .preInstructions(retry ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 })] : []).rpc()
    const members = cycle < 2 ? [founder] : roster
    if (split && cycle === 6) {
      signatures.push(await batch(first, members.slice(0, 1)))
      const partial = await read()
      assert(partial.active && partial.pendingOperations.eqn(expectedOperations - 3))
      await assert.rejects(batch(last, members.slice(1)), /IncompleteMemberList/)
      assert((await read()).pendingOperations.eq(partial.pendingOperations))
      signatures.push(await batch(last, members)) // includes retained predecessor
    } else {
      signatures.push(await batch(first, members))
    }
    assert((await rpc.getBalance(first.publicKey)) < starterSol)
    assert.equal(await balance(ata(last)), lastBefore)
    if (rebate > 0n) {
      const pending = await read()
      assert.deepEqual(pending.phase, { completion: {} })
      assert(pending.pendingOperations.eqn(expectedOperations))
      if (cycle === 6) {
        const wrong = complete.methods.rollCycle().accounts({
          pool, vault, progress, cranker: last.publicKey, cycleElectorate: pda('cycle-electorate', pool, new BN(cycle + 1)),
        }).remainingAccounts([meta(ata(first)), meta(TOKEN_PROGRAM_ID, false)])
        await assert.rejects(wrong.rpc(), /InvalidWithdrawalAccount/)
        assert((await read()).reservedRebate.eq(amount(rebate)))
      }
    }
    const completion = await finishWithdrawalOutcomes(complete, pool, last)
    assert.equal(completion.length, rebate === 0n ? 0 : 1)
    signatures.push(...completion)
    assert.deepEqual(await finishWithdrawalOutcomes(begin, pool, first), [])
    const recorded = await read()
    assert(!recorded.active && recorded.lastCompletedCycle.eqn(cycle))
    assert(recorded.lastCompletedOperations.eqn(expectedOperations))
    assert(recorded.lastRebatePaid.eq(amount(rebate)))
    assert.equal(await rpc.getBalance(pool), poolSol)
    assert.deepEqual(await snapshots(), [firstBefore, lastBefore + rebate, recipientBefore + payment, vaultBefore - payment - rebate])
    if (cycle === 6) {
      // Every transaction in the boundary, including both transfers, has
      // precisely one signer, a wallet without a member account.
      for (const signature of signatures) {
        const tx = await rpc.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
        assert(tx && tx.meta && !tx.meta.err)
        const message = tx.transaction.message
        assert.equal(message.header.numRequiredSignatures, 1)
        const payer = message.getAccountKeys().get(0)
        assert(payer.equals(first.publicKey) || payer.equals(last.publicKey))
        assert(tx.meta.preBalances[0] - tx.meta.postBalances[0] >= tx.meta.fee)
      }
      await assert.rejects(batch(last, members, true), /ConstraintSeeds/)
      assert.equal(await balance(ata(last)), lastBefore + rebate)
      for (const wallet of [first, last]) assert.equal(await rpc.getAccountInfo(member(wallet)), null)
    }
  }

  const settingsVote = await propose({ configurationModification: { ...settings, rebateRate: amount(rate), rebateCap: amount(cap) } })
  const admits = []
  for (const candidate of [voter, requester]) admits.push(await propose({
    admitMember: { candidateWallet: candidate.publicKey, vouchedBy: founder.publicKey },
  }))
  await roll(0, 2, 0n)
  for (const proposal of [settingsVote, ...admits]) await vote(proposal, founder)
  await roll(1, 5, 0n)
  assert.equal(await rpc.getAccountInfo(member(requester)), null)
  await roll(2, 7, 0n)
  assert((await state()).rebateRate.eq(amount(rate)))
  await assert.rejects(program.methods.executeConfigurationModification().accounts({
    pool, proposal: settingsVote, executor: first.publicKey,
  }).signers([first]).rpc(), /PoolLocked|ProposalNotExecutable/)
  await roll(3, 4, rate * 4n)
  await assert.rejects(program.methods.executeConfigurationModification().accounts({
    pool, proposal: settingsVote, executor: first.publicKey,
  }).signers([first]).rpc(), /ProposalNotExecutable/)

  // The two intervening boundaries collect six obligations and pay the
  // four-operation and capped seven-operation rebates before either transfer.
  const available = BigInt((await state()).totalConferredCapital.toString()) + 6n * obligation - rate * 4n - cap
  const payment = affordable ? 25_000_000n : available - (cap - 1n)
  const recipientStart = await balance(ata(recipient))
  const requests = [await request(10_000_000n, true), await request(payment - 10_000_000n, true)]
  const approvals = []
  for (const key of requests) approvals.push(await propose({ approveWithdrawal: { request: key } }))
  const limit = await propose({ setSpenderLimit: { member: member(requester), cap: amount(2_000_000n) } })
  await roll(4, 4, rate * 4n)
  for (const proposal of [...approvals, limit]) {
    await vote(proposal, founder)
    await vote(proposal, voter)
  }
  await vote(limit, requester) // only on the distinct supermajority allowance
  const unrelated = await propose({ setSpenderLimit: { member: member(voter), cap: new BN(1) } })
  await roll(5, 7, cap)
  assert.equal(await balance(ata(recipient)), recipientStart)
  const spend = (key, proposal, spenderCycle, executor = founder) => program.methods.spend().accounts({
    global, pool, vault, request: key, executor: executor.publicKey, executorMember: member(executor),
    requesterMember: member(requester), recipientUsdc: ata(proposal ? recipient : requester), proposal, spenderCycle,
  }).signers([executor]).rpc()
  await assert.rejects(spend(requests[0], approvals[0], null), /RolloverPaymentRequired/)
  const reward = affordable ? cap : 0n
  await roll(6, 8, reward, payment)
  assert.deepEqual((await program.account.proposal.fetch(unrelated)).state, { rejected: {} })
  for (const proposal of [...approvals, limit]) assert.deepEqual((await program.account.proposal.fetch(proposal)).state, { executed: {} })
  assert.equal(await balance(ata(recipient)) - recipientStart, payment)
  const confirmed = await read()
  assert.equal(BigInt(confirmed.spendable.toString()), available)
  const cycle = allowance(7)
  const grant = await program.account.spenderCycle.fetch(cycle)
  assert(grant.cap.eqn(2_000_000) && grant.spent.isZero())
  const rewards = await Promise.all([first, last].map(s => balance(ata(s))))
  const capped = await request(1_000_000n, false)
  await assert.rejects(spend(capped, null, cycle, last), /AccountNotInitialized/)
  const beforeCapped = await balance(ata(requester))
  await spend(capped, null, cycle)
  assert.equal(await balance(ata(requester)) - beforeCapped, 1_000_000n)
  assert.deepEqual(await Promise.all([first, last].map(s => balance(ata(s)))), rewards)
  assert.equal((await read()).lastRebatePaid.toString(), String(reward))
  assert.equal(await rpc.getBalance(pool), poolSol)
  console.log({ pool: pool.toBase58(), split, operations: confirmed.lastCompletedOperations.toNumber(), payment, reward })
  return [confirmed.lastCompletedOperations.toNumber(), payment, reward, (await state()).cumulativeBenefitPerMember.toString()]
}

const single = await run(false, true)
const split = await run(true, true)
assert.deepEqual(single, split)
await run(true, false)
console.log('Localnet production rollover passed with a capped rebate and a one-unit shortfall.')
