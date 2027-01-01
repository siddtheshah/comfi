// Isolated testing-enabled localnet. Only the production roll_cycle instruction
// performs boundary work; the test setting removes the wall-clock wait.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { AuthorityType, closeAccount, createAccount, createMint, getAccount, setAuthority,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountInstruction, createMintToInstruction, freezeAccount, thawAccount } from '@solana/spl-token'
import { requireLocalnet } from './user-account/client.mjs'
import { runRollover } from '../apps/shared/rollover-inventory.ts'
import { actionAccounts, memberAccounts, rollBatch } from '../apps/shared/rollover-settlement.ts'
import { readState } from '../apps/shared/rollover-state.ts'
import { rolloverOperator } from '../apps/shared/rollover-operator.ts'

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

const ata = signer => getAssociatedTokenAddressSync(mint, signer.publicKey)
async function setup() {
  const wallets = Array.from({ length: 7 }, () => Keypair.generate())
  const [founder, voter, requester] = wallets
  await program.provider.sendAndConfirm(new Transaction().add(...wallets.map(({ publicKey }) =>
    SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: publicKey, lamports: 150_000_000 }))))
  const funding = new Transaction()
  for (const signer of wallets) {
    funding.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata(signer), signer.publicKey, mint))
    if ([founder, requester, voter].includes(signer)) {
      funding.add(createMintToInstruction(mint, ata(signer), admin.publicKey, 500_000_000n))
    }
  }
  await program.provider.sendAndConfirm(funding)

  const { nextPoolId } = await program.account.globalConfig.fetch(global)
  const pool = pda('pool', nextPoolId)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const member = signer => pda('member', pool, signer.publicKey)
  await program.methods.createPool({
    ...settings, memberCap: 3, minimumDeposit: new BN(1_000_000), initialDeposit: amount(obligation),
    enrollmentFee: new BN(1_000_000), votingPeriodSeconds: new BN(60), timelockSeconds: new BN(0),
    creatorAliasHash: zeros, creatorEncryptionPublicKey: zeros, closureTiming: null, testingEnabled: true,
  }).accounts({
    global, pool, vault, usdcMint: mint, creator: founder.publicKey, creatorMember: member(founder),
    creatorUsdc: ata(founder), treasuryUsdc,
  }).signers([founder]).rpc()
  assert.equal((await program.account.pool.fetch(pool)).testingEnabled, true, 'Use the local testing build')
  return { wallets, pool }
}

async function run({ wallets, pool }, split, affordable) {
  const [founder, voter, requester, recipient, first, last, other] = wallets
  // The second third-party account can be recreated at the same address
  // with a different mint, unlike an ATA.
  const accountKey = Keypair.generate()
  const second = await createAccount(rpc, admin, mint, other.publicKey, accountKey)
  const destinations = [ata(recipient), second]
  const begin = client(first)
  const complete = client(last)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const member = signer => pda('member', pool, signer.publicKey)
  const progress = pda('rollover', pool)
  const state = () => program.account.pool.fetch(pool)
  const read = () => program.account.rolloverProgress.fetch(progress)
  const allowance = cycle => pda('cycle', pool, member(requester), new BN(cycle))
  const poolSol = await rpc.getBalance(pool)
  const propose = async action => {
    const proposal = pda('proposal', pool, (await state()).nextProposalId)
    const target = action.admitMember ? pda('member', pool, action.admitMember.candidateWallet)
      : action.approveWithdrawal?.request ?? action.setSpenderLimit?.member
    await program.methods.createProposal(action).accounts({
      pool, proposal, proposer: member(founder), proposerWallet: founder.publicKey,
    }).remainingAccounts(target ? [meta(target, false)] : []).signers([founder]).rpc()
    return proposal
  }
  const vote = async (proposal, signer) => {
    const voter = member(signer)
    await program.methods.vote(true).accounts({
      pool, proposal, voter, voterWallet: signer.publicKey, receipt: pda('vote', proposal, voter),
    }).signers([signer]).rpc()
  }
  const request = async (value, requiresProposal, payee = ata(recipient)) => {
    const request = pda('request', pool, (await state()).nextRequestId)
    await program.methods.requestWithdrawal({
      recipient: requiresProposal ? payee : ata(requester), amount: amount(value), justificationHash: zeros, requiresProposal,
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
  const control = pda('control', pool)
  const guard = () => program.account.control.fetch(control)
  const operator = rolloverOperator(begin, pool, first)
  const budget = pda('budget', pool, new BN(7))
  const liability = i => pda('liability', pool, new BN(i))
  const balances = () => Promise.all([vault, ata(recipient), second, ata(first), ata(last)].map(balance))
  const initial = await balances()
  const operations = []
  const phases = new Set()
  const raw = async keys => (await rpc.getMultipleAccountsInfo(keys)).map(a => a?.data)
  const journal = () => raw([pool, vault, control, progress, budget, liability(0), liability(1),
    ...requests, ...approvals, ata(recipient), second, ata(first), ata(last)])
  const settle = (i, who = first, destination = destinations[i], tokenMint = mint) => client(who).methods.settleWithdrawal().accounts({
    pool, control, progress, budget, liability: liability(i), request: requests[i], mint: tokenMint, vault,
    destination, cranker: who.publicKey,
  })
  let paid = 0n
  let substitutionChecks = 0
  const reserves = async reward => {
    const [p, c, b] = await Promise.all([state(), guard(), program.account.budget.fetch(budget)])
    assert(b.decision.accepted)
    assert(b.paid.eq(amount(paid)) && b.reserved.eq(amount(payment - paid)))
    assert(c.outstanding.eq(b.reserved) && c.rebateReserve.eq(amount(reward)))
    assert(p.withdrawalReserve.eq(b.reserved.add(c.rebateReserve)))
    for (const i of [0, 1]) {
      const entry = await program.account.liability.fetch(liability(i))
      const r = await program.account.withdrawalRequest.fetch(requests[i])
      assert(entry.destination.equals(destinations[i]) && entry.mint.equals(mint))
      assert(entry.beneficiary.equals(member(requester)) && r.requester.equals(entry.beneficiary))
      assert.deepEqual(r.status, entry.paid ? { spent: {} } : { outstanding: {} })
      assert.equal(await balance(destinations[i]) - initial[i + 1],
        entry.paid ? BigInt(r.amount.toString()) : 0n)
    }
  }
  const pay = async (i, signatures) => {
    signatures.push((await operator.settle(new BN(i))).tx)
    paid += i ? payment - obligation : obligation
    await reserves(0n)
    await assert.rejects(settle(i, last).rpc(), /InvalidWithdrawalAccount/)
  }
  const frozen = /AccountFrozen|Account is frozen|0x11/
  const roll = async (cycle, expectedOperations, rebate, payment = 0n) => {
    await deposit(cycle < 3 ? [founder] : roster)
    const before = await state()
    assert(before.currentCycle.eqn(cycle))
    const [vaultBefore, recipientBefore, otherBefore, firstBefore, lastBefore] = await balances()
    const signatures = []
    let publisher
    for (let step = 0; step < 100; step++) {
      publisher = step % 2 ? last : first
      const signer = publisher === first ? begin : complete
      const bank = await readState(signer, pool)
      const { expected, progress: checkpoint } = bank
      const { phase, owner, transition } = expected
      phases.add(Object.keys(phase)[0])
      const replay = () => {
        const previous = publisher === first ? last : first
        return rollBatch({ ...bank, program: client(previous) }, previous.publicKey, [], false).rpc()
      }
      if (owner.rollover) {
        const committed = await state()
        assert(committed.currentCycle.eqn(cycle))
        assert.equal(committed.memberCount, before.memberCount)
        assert(committed.rebateRate.eq(before.rebateRate))
        if (cycle === 6 && split && phase.members && checkpoint.plannedOperations != null) {
          const links = await memberAccounts(bank, 1)
          if (links.length === 2) {
            await assert.rejects(rollBatch(bank, publisher.publicKey, links.slice(1), false).rpc(), /IncompleteMemberList/)
          }
        }
        if (cycle === 6 && phase.budget) {
          assert(committed.withdrawalReserve.isZero() && (await guard()).outstanding.isZero())
          if (split && affordable) {
            const { accounts, proposal } = await actionAccounts(bank)
            if (proposal.action.approveWithdrawal) {
              const destination = accounts.find(a => destinations.some(d => d.equals(a.pubkey)))
              assert(destination)
              destination.pubkey = ata(requester)
              const before = await journal()
              await assert.rejects(rollBatch(bank, publisher.publicKey, accounts, false).rpc(), /RecipientMismatch/)
              assert.deepEqual(await journal(), before)
              substitutionChecks++
            }
          }
        }
        if (cycle === 6 && !paid && phase.budgetResults && checkpoint.workCursor.isZero()) {
          await reserves(0n)
          if (split && affordable) {
            // After acceptance even the requester's own USDC account is not
            // a substitute. The token authority can change independently.
            const alternate = await createMint(rpc, admin, admin.publicKey, null, 6)
            const before = await journal()
            await assert.rejects(settle(0, last, ata(requester)).rpc(), /RecipientMismatch/)
            await assert.rejects(settle(0, last, destinations[0], alternate).rpc(), /InvalidWithdrawalAccount/)
            assert.deepEqual(await journal(), before)
            await setAuthority(rpc, admin, destinations[0], other, AuthorityType.AccountOwner, last.publicKey)
            assert((await getAccount(rpc, destinations[0])).owner.equals(last.publicKey))

            await closeAccount(rpc, admin, second, admin.publicKey, other)
            const closed = await journal()
            await assert.rejects(settle(1, last).rpc(), /AccountNotInitialized/)
            assert.deepEqual(await journal(), closed)
            await createAccount(rpc, admin, alternate, other.publicKey, accountKey)
            const wrongMint = await journal()
            await assert.rejects(settle(1, last).rpc(), /ConstraintTokenMint/)
            assert.deepEqual(await journal(), wrongMint)
            await closeAccount(rpc, admin, second, other.publicKey, other)
            await createAccount(rpc, admin, mint, voter.publicKey, accountKey)
            assert((await getAccount(rpc, second)).owner.equals(voter.publicKey))
            await reserves(0n)
          }
          // The second instruction fails after the first SPL transfer. Both
          // the transfer and all writes to the payment journal must revert.
          await freezeAccount(rpc, admin, second, mint, admin)
          const snapshot = await journal()
          await assert.rejects(settle(1).rpc(), frozen)
          assert.deepEqual(await journal(), snapshot)
          const tx = new Transaction().add(await settle(0).instruction(), await settle(1).instruction())
          const signature = await rpc.sendTransaction(tx, [first], { skipPreflight: true })
          const failure = await rpc.confirmTransaction(signature, 'confirmed')
          assert.deepEqual(failure.value.err, { InstructionError: [1, { Custom: 17 }] }) // SPL AccountFrozen
          const failed = await rpc.getTransaction(signature, { commitment: 'confirmed' })
          assert(failed.meta.logMessages.includes(`Program ${program.programId} success`))
          assert.deepEqual(await journal(), snapshot)
          if (split) {
            await pay(0, signatures)
            await assert.rejects(replay(), /InvalidRolloverProgress/)
            continue
          }
        }
        if (phase.completion) {
          assert(checkpoint.pendingOperations.eqn(expectedOperations))
          assert(checkpoint.reservedRebate.eq(amount(rebate)))
          await assert.rejects(deposit([founder]), /CycleRollRequired/)
          if (rebate) {
            const snapshot = await raw([pool, control, progress, vault, pda('rebate', pool, transition)])
            await assert.rejects(replay(), /InvalidWithdrawalAccount/)
            assert.deepEqual(await raw([pool, control, progress, vault, pda('rebate', pool, transition)]), snapshot)
            await freezeAccount(rpc, admin, ata(publisher), mint, admin)
          }
        }
      }
      const result = await runRollover(signer, pool, before, publisher, { maxBatches: 1, chunkSize: split ? 1 : 20 })
      assert.deepEqual(result.errors, [])
      assert.equal(result.txs.length + result.inventoryTxs.length, 1)
      signatures.push(...result.txs, ...result.inventoryTxs)
      if (result.published) {
        assert(phase.completion)
        await assert.rejects(replay(), /ConstraintSeeds/)
        break
      }
      if (owner.rollover && !phase.proposals) await assert.rejects(replay(), /InvalidRolloverProgress/)
    }
    const recorded = await read()
    assert(!recorded.active && recorded.lastCompletedCycle.eqn(cycle))
    operations.push(recorded.lastCompletedOperations.toNumber())
    assert.equal(operations.at(-1), expectedOperations)
    assert((await state()).currentCycle.eqn(cycle + 1))
    assert.equal(await rpc.getBalance(pool), poolSol)
    assert.equal(await balance(ata(first)), firstBefore)
    assert.equal(await balance(ata(last)), lastBefore)
    if (payment) await reserves(rebate)
    if (rebate) {
      const transition = new BN(cycle + 1)
      const destination = ata(publisher)
      await assert.rejects(operator.collect(transition, ata(publisher === first ? last : first)), /RecipientMismatch/)
      await assert.rejects(operator.collect(transition, destination), frozen)
      assert((await guard()).rebateReserve.eq(amount(rebate)))
      await thawAccount(rpc, admin, destination, mint, admin)
      signatures.push((await operator.collect(transition, destination)).tx)
      await assert.rejects(operator.collect(transition, destination), /No unpaid rebate/)
    }
    assert((await read()).lastRebatePaid.eq(amount(rebate)))
    if (payment) {
      await reserves(0n)
      await thawAccount(rpc, admin, second, mint, admin)
      await pay(1, signatures)
      if (!split) await pay(0, signatures)
    }
    assert.deepEqual(await balances(), [vaultBefore - payment - rebate, recipientBefore + (payment ? obligation : 0n),
      otherBefore + (payment ? payment - obligation : 0n), firstBefore + (publisher === first ? rebate : 0n),
      lastBefore + (publisher === last ? rebate : 0n)])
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
  const requests = [await request(10_000_000n, true), await request(payment - 10_000_000n, true, second)]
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
  // Approval survives a transfer of authority before acceptance.
  await setAuthority(rpc, admin, destinations[0], recipient, AuthorityType.AccountOwner, other.publicKey)
  assert((await getAccount(rpc, destinations[0])).owner.equals(other.publicKey))
  const reward = affordable ? cap : 0n
  await roll(6, 8, reward, payment)
  if (split && affordable) assert.equal(substitutionChecks, 2)
  assert.deepEqual((await program.account.proposal.fetch(unrelated)).state, { rejected: {} })
  for (const proposal of [...approvals, limit]) assert.deepEqual((await program.account.proposal.fetch(proposal)).state, { executed: {} })
  assert.equal(await balance(ata(recipient)) - recipientStart, obligation)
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
  const [cash, one, two, a, b] = await balances()
  const final = await state()
  for (const phase of ['proposals', 'actions', 'budget', 'budgetResults', 'members', 'completion']) {
    assert(phases.has(phase), `Did not interrupt ${phase}`)
  }
  if (split) assert(phases.has('planning'))
  return { operations, cash, one: one - initial[1], two: two - initial[2], rewards: a + b - initial[3] - initial[4],
    reserve: final.withdrawalReserve.toString(), benefit: final.cumulativeBenefitPerMember.toString(),
    capital: final.totalConferredCapital.toString() }
}

// Allocate the global pool IDs serially, then run isolated wallets in parallel.
const cases = [await setup(), await setup(), await setup(), await setup()]
const [single, split, short, shortSplit] = await Promise.all([
  run(cases[0], false, true), run(cases[1], true, true),
  run(cases[2], false, false), run(cases[3], true, false),
])
assert.deepEqual(single, split)
assert.deepEqual(short, shortSplit)
console.log('Localnet production rollover passed with a capped rebate and a one-unit shortfall.')
