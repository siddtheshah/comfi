import { finishWithdrawalOutcomes, prepareRollover } from '../apps/shared/rollover-inventory.ts'
// Run on an isolated localnet with the testing build and an initialized GlobalConfig.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token'
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { prepareClosureClaims } from '../apps/shared/closure-claims.ts'
import { requireTestRpc } from './user-account/client.mjs'

const connection = new Connection(requireTestRpc(process.argv[2]), 'confirmed')
const fixture = process.env.COMFI_LOCALNET_STATE_DIR
assert(fixture, 'Set COMFI_LOCALNET_STATE_DIR to an isolated fixture directory')
const mode = process.argv[3]
assert([undefined, 'prepare-legacy', 'verify-migration', 'escrow', 'scan', 'funding', 'terminal'].includes(mode), 'Unknown closure test mode')
const legacyFixturePath = resolve(fixture, 'closure-upgrade.json')
const load = async path => JSON.parse(await readFile(path, 'utf8'))
const payer = Keypair.fromSecretKey(Uint8Array.from(await load(resolve(fixture, 'administrator.json'))))
const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: 'confirmed' })
const program = new anchor.Program(await load('target/idl/comfi.json'), provider)
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program.programId)[0]
const seed = name => Buffer.from(name)
const number = value => new BN(value).toArrayLike(Buffer, 'le', 8)
const meta = (pubkey, isWritable = false) => ({ pubkey, isSigner: false, isWritable })
const units = amount => new BN(amount * 1_000_000)
const balance = async address => BigInt((await connection.getTokenAccountBalance(address)).value.amount)
const global = pda(seed('global'))
const config = await program.account.globalConfig.fetch(global)
const mint = config.usdcMint
const zeros = Array(32).fill(0)

const membersForPool = (pool, signers) => signers.map(signer => ({
  signer, wallet: signer.publicKey, usdc: getAssociatedTokenAddressSync(mint, signer.publicKey),
  member: pda(seed('member'), pool.toBuffer(), signer.publicKey.toBuffer()),
}))
const claim = (pool, vault, member) => program.methods.claimClosureRefund().accounts({
  global, pool, vault, member: member.member, memberWallet: member.wallet, memberUsdc: member.usdc,
}).signers([member.signer]).rpc()
const tally = (pool, vault, members) => program.methods.tallyClosureClaims().accounts({ pool, vault })
  .remainingAccounts(members.map(member => meta(member.member))).rpc()
const prepare = (pool, vault, head, successor) => prepareClosureClaims(
  connection, program.programId, pool, vault, head.member.toBase58(),
  new Map([[head.member.toBase58(), successor.member.toBase58()], [successor.member.toBase58(), null]]),
  transaction => provider.sendAndConfirm(transaction),
)

async function verifyRefundOrder(order, signers, budget = 0) {
  const obligation = budget ? budget / 4 : 10
  const { nextPoolId } = await program.account.globalConfig.fetch(global)
  const pool = pda(seed('pool'), number(nextPoolId))
  const [creator, leaver, small] = membersForPool(pool, signers)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  await program.methods.createPool({
    memberCap: 3, minimumDeposit: units(1), memberObligationAmount: units(obligation), initialDeposit: units(obligation),
    enrollmentFee: units(1), voteThreshold: 5001, votingPeriodSeconds: new BN(60), timelockSeconds: new BN(0),
    cycleDurationSeconds: new BN(60),
    creatorAliasHash: zeros, creatorEncryptionPublicKey: zeros, closureTiming: null, testingEnabled: true,
    spenderLimitDeadlineCycles: new BN(1), withdrawalDeadlineCycles: new BN(1), configModificationDeadlineCycles: new BN(1),
    spenderLimitExecutionMode: { thresholdMet: {} }, withdrawalExecutionMode: { onDeadline: {} },
    configModificationExecutionMode: { onDeadline: {} },
  }).accounts({
    global, pool, vault, usdcMint: mint, creator: creator.wallet, creatorMember: creator.member,
    creatorUsdc: creator.usdc, treasuryUsdc: config.treasuryUsdc,
  }).signers([creator.signer]).rpc()

  const state = () => program.account.pool.fetch(pool)
  const deposit = (member, amount = 10) => program.methods.deposit(units(amount)).accounts({
    global, pool, vault, member: member.member, memberWallet: member.wallet, sourceUsdc: member.usdc,
  }).signers([member.signer]).rpc()
  const progress = pda(seed('rollover'), pool.toBuffer())
  const roll = async (members, resolutions = 0) => {
    const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number((await state()).currentCycle))
    const before = await state()
    await prepareRollover(program, pool, before, payer)
    const prepared = await program.account.rolloverProgress.fetch(progress)
    assert.deepEqual(prepared.phase, { members: {} })
    assert(prepared.pendingOperations.eqn(resolutions))
    const submit = (batch, cranker) => program.methods.testRollCycle()
      .accounts({ pool, vault, progress, cranker: cranker.publicKey, cycleElectorate })
      .remainingAccounts(batch.map(member => meta(member.member, true)))
      .signers(cranker === payer ? [] : [cranker]).rpc()
    if (members.length > 1) {
      await assert.rejects(submit([members[0], members[0]], payer), /IncompleteMemberList/)
      await submit(members.slice(0, 1), payer)
      const frozen = await program.account.rolloverProgress.fetch(progress)
      assert.equal(frozen.active, true)
      assert(frozen.pendingOperations.eqn(resolutions + 1))
      assert.equal(frozen.fundedMembers, before.fundedMemberCount)
      assert(frozen.endingCycle.eq(before.currentCycle))
      assert(frozen.upperBound.eq(before.nextProposalId))
      await submit(members, creator.signer)
      const done = await program.account.rolloverProgress.fetch(progress)
      assert(done.cutoff.eq(frozen.cutoff))
      assert(done.spendable.eq(frozen.spendable))
    } else {
      await submit(members, payer)
    }
    if (prepared.failedRequests.eqn(2)) {
      // Interrupt after one replacement. A different cranker resumes below.
      const approval = pda(seed('proposal'), pool.toBuffer(), number(prepared.nextFailure))
      const { action } = await program.account.proposal.fetch(approval)
      const outcome = pda(seed('withdrawal-outcome'), approval.toBuffer())
      const successor = pda(seed('proposal'), pool.toBuffer(), number(before.nextProposalId))
      const record = (request, next) => program.methods.recordWithdrawalFailure().accounts({
        pool, progress, approval, request, outcome, successor: next, cranker: creator.wallet,
      }).signers([creator.signer]).rpc()
      const request = action.approveWithdrawal.request
      await assert.rejects(record(request, null), /InvalidRolloverProgress/)
      await assert.rejects(record(pda(seed('request'), pool.toBuffer(), number(0)), successor), /InvalidWithdrawalAccount/)
      assert.equal(await connection.getAccountInfo(outcome), null)
      assert.equal(await connection.getAccountInfo(successor), null)
      await record(request, successor)
      const partial = await program.account.rolloverProgress.fetch(progress)
      assert(partial.active && !partial.nextFailure.eq(prepared.nextFailure))
      assert.equal((await state()).scanningWithdrawals, true)
      assert.equal((await finishWithdrawalOutcomes(program, pool, payer)).length, 1)
    }
    const afterMembers = await state()
    if (afterMembers.isClosing && afterMembers.memberCount > 0) {
      // Interrupt the tally, reject a replay and resume with another wallet.
      const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(afterMembers.currentCycle))
      const tallyOne = member => program.methods.rollCycle()
        .accounts({ pool, vault, progress, cranker: creator.wallet, cycleElectorate })
        .remainingAccounts([meta(member.member)]).signers([creator.signer]).rpc()
      await assert.rejects(tallyOne(creator), /IncompleteMemberList/)
      await tallyOne(small)
      await assert.rejects(claim(pool, vault, leaver), /CycleRollRequired/)
      await assert.rejects(tally(pool, vault, [creator]), /CycleRollRequired/)
      assert((await program.account.rolloverProgress.fetch(progress)).planNext.equals(afterMembers.memberCount === 3 ? leaver.member : creator.member))
    }
    const remaining = await finishWithdrawalOutcomes(program, pool, payer)
    const tallyTxs = afterMembers.isClosing ? 1 : 0
    const payoutTxs = prepared.reservedRebate.isZero() ? 0 : 1
    assert.equal(remaining.length, Number(prepared.failedRequests.eqn(1)) + tallyTxs + payoutTxs)
    const completed = await program.account.rolloverProgress.fetch(progress)
    assert.equal(completed.active, false)
    assert.deepEqual(completed.phase, { completed: {} })
    assert(completed.lastCompletedCycle.eq(before.currentCycle))
    assert(completed.pendingOperations.isZero())
    assert(completed.lastCompletedOperations.eqn(members.length + 1 + resolutions + (afterMembers.isClosing ? afterMembers.memberCount : 0)))
    assert(completed.lastRebatePaid.eq(prepared.reservedRebate))
    assert(completed.rebateRate.eq(before.rebateRate))
    assert(completed.rebateCap.eq(before.rebateCap))
  }
  const propose = async (action, remaining = []) => {
    const proposal = pda(seed('proposal'), pool.toBuffer(), number((await state()).nextProposalId))
    await program.methods.createProposal(action).accounts({
      pool, proposal, proposer: creator.member, proposerWallet: creator.wallet,
    }).remainingAccounts(remaining).signers([creator.signer]).rpc()
    return proposal
  }
  const pass = async (proposal, voters, finalize = true) => {
    for (const voter of voters) {
      const receipt = pda(seed('vote'), proposal.toBuffer(), voter.member.toBuffer())
      await program.methods.vote(true).accounts({
        pool, proposal, receipt, voter: voter.member, voterWallet: voter.wallet,
      }).signers([voter.signer]).rpc()
    }
    if (finalize) await program.methods.testFinalizeProposal().accounts({ pool, proposal }).rpc()
  }

  if (budget) {
    // Four funded cycles provide exactly the target. A fifth deposit stays
    // protected as surplus until after the decision has been committed.
    const limit = await propose({ setSpenderLimit: { member: creator.member, cap: units(40) } })
    await deposit(creator, obligation)
    await roll([creator])
    await pass(limit, [creator])
    // A wallet at the exact recorded address is a verified non-token destination.
    const invalidDestination = budget === 111
    const secondRecipient = invalidDestination ? small.wallet : creator.usdc
    const requestPayment = async (id, amount) => {
      const request = pda(seed('request'), pool.toBuffer(), number(id))
      await program.methods.requestWithdrawal({
        recipient: id === 1 ? secondRecipient : creator.usdc, amount: units(amount), justificationHash: zeros, requiresProposal: true,
      }).accounts({ pool, request, member: creator.member, memberWallet: creator.wallet }).signers([creator.signer]).rpc()
      return request
    }
    const amounts = budget === 110 ? [50, 60] : [60, 50]
    const requests = [await requestPayment(0, amounts[0]), await requestPayment(1, amounts[1])]
    const approvals = []
    for (const request of [...requests, requests[0]]) {
      approvals.push(await propose({ approveWithdrawal: { request } }))
    }
    const closeAtShortfall = mode === 'terminal' ? await propose({ closePool: {} }) : null
    await deposit(creator, obligation)
    await roll([creator])
    if (closeAtShortfall) await pass(closeAtShortfall, [creator])
    for (const proposal of approvals) await pass(proposal, [creator])
    const delayedRequest = closeAtShortfall ? await requestPayment(2, 1) : null
    const delayedProposal = delayedRequest ? await propose({ approveWithdrawal: { request: delayedRequest } }) : null
    await deposit(creator, obligation)
    await roll([creator], 1)
    assert.deepEqual((await program.account.proposal.fetch(limit)).state, { executed: {} })
    const spend = (request, proposal, spenderCycle = null) => program.methods.spend().accounts({
      global, pool, vault, request, executor: creator.wallet, executorMember: creator.member,
      requesterMember: creator.member, recipientUsdc: creator.usdc, proposal, spenderCycle,
    }).signers([creator.signer]).rpc()
    await assert.rejects(spend(requests[0], approvals[0]), /RolloverPaymentRequired/)
    await deposit(creator, obligation)
    const before = await state()
    const balanceBefore = await balance(vault)
    const read = () => program.account.rolloverProgress.fetch(progress)
    const inventory = pda(seed('rollover-inventory'), pool.toBuffer(), number(0))
    if (closeAtShortfall) {
      await pass(delayedProposal, [creator])
      await assert.rejects(program.methods.executeClosePool().accounts({
        caller: payer.publicKey, pool, global, vault, proposal: closeAtShortfall,
      }).rpc(), /WithdrawalReserveProtected/)
      await prepareRollover(program, pool, before, payer)
      const prepared = await read()
      assert(prepared.failedRequests.eqn(2) && prepared.delayedApprovals.eqn(1))
      assert(prepared.votedClose && prepared.pendingOperations.eqn(1))
      const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(before.currentCycle))
      await program.methods.rollCycle().accounts({ pool, vault, progress, cranker: payer.publicKey, cycleElectorate })
        .remainingAccounts([meta(creator.member, true)]).rpc()
      assert.deepEqual((await read()).phase, { terminal: {} })
      await assert.rejects(claim(pool, vault, creator), /CycleRollRequired/)
      await finishWithdrawalOutcomes(program, pool, creator.signer)
      const closed = await state()
      assert(closed.isClosing && closed.nextProposalId.eq(before.nextProposalId) && closed.pendingApprovals.isZero())
      assert((await read()).lastCompletedOperations.eqn(4))
      for (const approved of [approvals[0], approvals[1], delayedProposal]) {
        const outcome = await program.account.withdrawalOutcome.fetch(pda(seed('withdrawal-outcome'), approved.toBuffer()))
        assert.equal(outcome.successor, null)
        assert.deepEqual(outcome.reason, approved === delayedProposal ? { poolClosed: {} } : { shortfall: {} })
      }
      assert.equal(await balance(vault), balanceBefore)
      const start = await balance(creator.usdc)
      await claim(pool, vault, creator)
      assert.equal(await balance(creator.usdc) - start, balanceBefore)
      assert.deepEqual(await finishWithdrawalOutcomes(program, pool, payer), [])
      console.log('Closing shortfall and delayed approval recorded without successors. Full refund verified.')
      return
    }
    const buildBatch = (fail, cursor, keys, cranker) => {
      const args = [new BN(0), new BN(cursor), before.currentCycle]
      const builder = fail ? program.methods.failRolloverWithdrawals(...args) : program.methods.scanRolloverWithdrawals(...args)
      return builder.accounts({ pool, progress, vault, inventory, cranker: cranker.publicKey })
        .remainingAccounts(keys.map(key => meta(key, true)))
    }
    const batch = (fail, cursor, keys, cranker) => buildBatch(fail, cursor, keys, cranker)
      .signers(cranker === payer ? [] : [cranker]).rpc()
    const prefix = [limit, approvals[0], requests[0]]
    await assert.rejects(batch(true, 0, prefix, payer), /InvalidRolloverProgress/)
    // Competing transactions name the same cursor. Only one can commit.
    const latest = await connection.getLatestBlockhash('confirmed')
    const results = await Promise.all([payer, creator.signer].map(async signer => {
      const tx = await buildBatch(false, 0, prefix, signer).transaction()
      tx.feePayer = signer.publicKey
      tx.recentBlockhash = latest.blockhash
      tx.sign(signer)
      const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true })
      return (await connection.confirmTransaction({ ...latest, signature }, 'confirmed')).value.err
    }))
    assert.equal(results.filter(error => error === null).length, 1)
    const code = program.rawIdl.errors.find(e => e.name === 'InvalidRolloverProgress').code
    assert.deepEqual(results.find(Boolean), { InstructionError: [0, { Custom: code }] })
    assert.equal((await read()).withdrawalsFunded, null)
    assert((await state()).withdrawalReserve.isZero())
    await batch(false, 2, [approvals[1], requests[1], approvals[2], requests[0]], payer)
    const decision = await read()
    assert(decision.spendable.eq(units(budget)) && decision.dueAmount.eq(units(110)))
    assert(decision.dueRequests.eqn(2))
    assert.equal(decision.withdrawalsFunded, budget >= 110)
    const reserve = units(budget >= 110 ? 110 : 0)
    assert(decision.withdrawalReserve.eq(reserve) && (await state()).withdrawalReserve.eq(reserve))
    if (budget < 110) {
      assert.deepEqual(decision.phase, { shortfall: {} })
      await assert.rejects(batch(false, 0, prefix, payer), /InvalidRolloverProgress/)
      await assert.rejects(batch(true, 0, [approvals[0]], payer), /InvalidWithdrawalAccount/)
      await assert.rejects(batch(true, 0, [approvals[0], requests[1]], payer), /InvalidWithdrawalAccount/)
      await batch(true, 0, prefix.slice(1), creator.signer)
      assert((await read()).failedRequests.eqn(1))
      await assert.rejects(batch(true, 0, prefix, payer), /InvalidRolloverProgress/)
      const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(before.currentCycle))
      await assert.rejects(program.methods.testRollCycle()
        .accounts({ pool, vault, progress, cranker: payer.publicKey, cycleElectorate })
        .remainingAccounts([meta(creator.member, true)]).rpc(), /IncompleteWithdrawalScan/)
    } else {
      assert.deepEqual(decision.phase, { payments: {} })
      const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(before.currentCycle))
      const payment = (recipient, index = 1) => program.methods.rollCycle()
        .accounts({ pool, vault, progress, cranker: creator.wallet, cycleElectorate })
        .remainingAccounts([meta(approvals[index], true), meta(requests[index], true),
          meta(creator.member, true), meta(recipient, true), meta(TOKEN_PROGRAM_ID)])
        .signers([creator.signer])
      await assert.rejects(payment(small.usdc).rpc(), /RecipientMismatch/)
      await assert.rejects(payment(creator.usdc, 0).rpc(), /InvalidRolloverProposal/)
      // A bundled standalone attempt must roll back the preceding payment.
      const standalone = await program.methods.spend().accounts({
        global, pool, vault, request: requests[0], executor: creator.wallet, executorMember: creator.member,
        requesterMember: creator.member, recipientUsdc: creator.usdc, proposal: approvals[0], spenderCycle: null,
      }).instruction()
      await assert.rejects(payment(secondRecipient).postInstructions([standalone]).rpc(), /CycleRollRequired/)
      assert.equal(await balance(vault), balanceBefore)
      assert((await read()).nextPayment.eq(decision.nextPayment))
      const recipientBefore = await balance(creator.usdc)
      await payment(secondRecipient).rpc()
      assert.equal(await balance(creator.usdc) - recipientBefore, invalidDestination ? 0n : BigInt(amounts[1]) * 1_000_000n)
      assert((await state()).withdrawalReserve.eq(units(amounts[0])))
      await assert.rejects(payment(secondRecipient).preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ]).rpc(), /InvalidRolloverProposal/)
    }
    await roll([creator], budget < 110 ? 0 : invalidDestination ? 1 : 2)
    const completed = await read()
    const after = await state()
    assert(after.withdrawalReserve.isZero())
    assert.deepEqual((await program.account.proposal.fetch(approvals[2])).state, { superseded: {} })
    const paid = invalidDestination ? units(amounts[0]) : reserve
    assert(after.cumulativeBenefitPerMember.sub(before.cumulativeBenefitPerMember).eq(paid.mul(new BN('1000000000000'))))
    assert.equal(balanceBefore - await balance(vault), BigInt(paid.toString()))
    if (budget < 110) {
      assert(completed.failedRequests.eqn(2) && completed.failedAmount.eq(units(110)))
      assert(completed.unresolvedCount.isZero())
      for (const item of await program.account.proposal.fetchMultiple(approvals.slice(0, 2))) assert.deepEqual(item.state, { fundingFailed: {} })
      for (const item of await program.account.withdrawalRequest.fetchMultiple(requests)) assert.deepEqual(item.status, { pending: {} })
      await assert.rejects(spend(requests[0], approvals[0]), /RolloverPaymentRequired/)
    } else if (invalidDestination) {
      assert(completed.failedRequests.eqn(1) && completed.failedAmount.eq(units(amounts[1])))
      assert.deepEqual((await program.account.proposal.fetch(approvals[1])).state, { paymentFailed: {} })
      assert.deepEqual((await program.account.withdrawalRequest.fetch(requests[1])).status, { pending: {} })
      assert.deepEqual((await program.account.withdrawalRequest.fetch(requests[0])).status, { spent: {} })
    } else {
      for (const item of await program.account.proposal.fetchMultiple(approvals.slice(0, 2))) assert.deepEqual(item.state, { executed: {} })
      for (const item of await program.account.withdrawalRequest.fetchMultiple(requests)) assert.deepEqual(item.status, { spent: {} })
      await assert.rejects(spend(requests[0], approvals[0]), /RequestNotPending/)
    }
    const failures = budget < 110 ? [0, 1] : invalidDestination ? [1] : []
    assert(after.nextProposalId.eq(before.nextProposalId.addn(failures.length)))
    const outcomeFor = approval => pda(seed('withdrawal-outcome'), approval.toBuffer())
    for (const index of failures) {
      const record = await program.account.withdrawalOutcome.fetch(outcomeFor(approvals[index]))
      assert(record.request.equals(requests[index]) && record.endingCycle.eq(before.currentCycle))
      assert.deepEqual(record.reason, invalidDestination ? { invalidDestination: {} } : { shortfall: {} })
      const retry = await program.account.proposal.fetch(record.successor)
      assert(retry.action.approveWithdrawal.request.equals(requests[index]))
      assert(retry.votingCycle.eq(after.currentCycle) && retry.deadlineCycle.eq(after.currentCycle.add(after.withdrawalDeadlineCycles).subn(1)))
      assert.equal(retry.yesVotes + retry.noVotes, 0)
      assert(retry.executableCycle.isZero() && retry.executableAfter.isZero())
      await pass(record.successor, [creator])
    }
    if (failures.length) {
      await deposit(creator, obligation)
      await roll([creator])
      await deposit(creator, obligation)
      await roll([creator], invalidDestination ? 0 : 2)
      if (invalidDestination) {
        const first = await program.account.withdrawalOutcome.fetch(outcomeFor(approvals[1]))
        const second = await program.account.withdrawalOutcome.fetch(outcomeFor(first.successor))
        assert.deepEqual(second.reason, { invalidDestination: {} })
        assert(!second.successor.equals(first.successor))
        assert.equal((await program.account.proposal.fetch(second.successor)).yesVotes, 0)
        // The final member departs at the next payment boundary. Preserve the
        // verified failure but do not allocate another ID in a closing pool.
        await pass(second.successor, [creator])
        await deposit(creator, obligation)
        await roll([creator])
        const last = await state()
        await program.methods.leavePool().accounts({
          global, pool, vault, member: creator.member, user: creator.wallet, userUsdc: creator.usdc, prevMember: null,
        }).signers([creator.signer]).rpc()
        await roll([creator])
        const closed = await state()
        assert(closed.isClosing && closed.nextProposalId.eq(last.nextProposalId))
        const terminal = await program.account.withdrawalOutcome.fetch(outcomeFor(second.successor))
        assert.deepEqual(terminal.reason, { memberIneligible: {} })
        assert.equal(terminal.successor, null)
      } else {
        for (const item of await program.account.withdrawalRequest.fetchMultiple(requests)) assert.deepEqual(item.status, { spent: {} })
      }
    }
    console.log('Verified collective funding with', budget, 'USDC.')
    return
  }

  const leaverAdmission = await propose({ admitMember: { candidateWallet: leaver.wallet, vouchedBy: creator.wallet } })
  const smallAdmission = await propose({ admitMember: { candidateWallet: small.wallet, vouchedBy: creator.wallet } })
  const inventory = pda(seed('rollover-inventory'), pool.toBuffer(), number(0))
  const index = (...proposals) => program.methods.indexRolloverProposals(new BN(0))
    .accounts({ pool, progress, inventory, cranker: payer.publicKey })
    .remainingAccounts(proposals.map(key => meta(key))).rpc()
  assert.equal(await connection.getAccountInfo(progress), null)
  await assert.rejects(index(smallAdmission), /InvalidRolloverProposal/)
  await assert.rejects(index(leaverAdmission, leaverAdmission), /InvalidRolloverProposal/)
  assert.equal(await connection.getAccountInfo(progress), null)
  const firstElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(0))
  await assert.rejects(program.methods.testRollCycle()
    .accounts({ pool, vault, progress, cranker: payer.publicKey, cycleElectorate: firstElectorate })
    .remainingAccounts([meta(creator.member, true)]).rpc(), /IncompleteRolloverInventory/)
  assert.equal(await connection.getAccountInfo(firstElectorate), null)
  await index(leaverAdmission)
  await assert.rejects(index(leaverAdmission), /InvalidRolloverProposal/)
  assert.equal((await program.account.rolloverProgress.fetch(progress)).nextUnindexed.toNumber(), 1)
  await index(smallAdmission)
  assert.deepEqual((await program.account.rolloverInventory.fetch(inventory)).ids.map(id => id.toNumber()), [0, 1])
  const initial = await state()
  assert(initial.rebateRate.isZero() && initial.rebateCap.isZero())
  // Leave enough unvoted proposals to force multiple resolution batches
  // and move the approved settings from page 1 into page 0.
  const unvoted = []
  if (mode === 'scan') {
    for (let batch = 0; batch < 8; batch++) {
      const tx = new Transaction()
      for (let i = 0; i < 8; i++) {
        const proposal = pda(seed('proposal'), pool.toBuffer(), number(2 + unvoted.length))
        unvoted.push(proposal)
        tx.add(await program.methods.createProposal({
          setSpenderLimit: { member: creator.member, cap: units(1) },
        }).accounts({ pool, proposal, proposer: creator.member, proposerWallet: creator.wallet }).instruction())
      }
      await provider.sendAndConfirm(tx, [creator.signer])
    }
  }
  const settings = await propose({ configurationModification: {
    voteThreshold: initial.voteThreshold, cycleDurationSeconds: initial.cycleDurationSeconds,
    memberObligationAmount: initial.memberObligationAmount,
    spenderLimitDeadlineCycles: initial.spenderLimitDeadlineCycles,
    withdrawalDeadlineCycles: initial.withdrawalDeadlineCycles,
    configModificationDeadlineCycles: initial.configModificationDeadlineCycles,
    spenderLimitExecutionMode: initial.spenderLimitExecutionMode,
    withdrawalExecutionMode: initial.withdrawalExecutionMode,
    configModificationExecutionMode: initial.configModificationExecutionMode,
    rebateRate: new BN(250_000), rebateCap: units(3),
  } })
  await deposit(creator)
  await roll([creator])
  const request = pda(seed('request'), pool.toBuffer(), number(0))
  await program.methods.requestWithdrawal({
    recipient: creator.usdc, amount: units(45), justificationHash: zeros, requiresProposal: true,
  }).accounts({ pool, request, member: creator.member, memberWallet: creator.wallet }).signers([creator.signer]).rpc()
  const spend = await propose({ approveWithdrawal: { request } })
  await pass(settings, [creator])
  await pass(leaverAdmission, [creator])
  await pass(smallAdmission, [creator])
  await deposit(creator)
  await roll([creator], unvoted.length)
  if (unvoted.length) {
    const recorded = await program.account.rolloverProgress.fetch(progress)
    assert(recorded.scanBound.eqn(68) && recorded.unresolvedCount.eqn(4))
    const page = await program.account.rolloverInventory.fetch(inventory)
    assert.deepEqual(page.ids.slice(0, 3).map(id => id.toNumber()), [0, 1, 66])
    for (const proposal of await program.account.proposal.fetchMultiple(unvoted)) {
      assert.deepEqual(proposal.state, { rejected: {} })
    }
  }
  await program.methods.executeConfigurationModification().accounts({
    executor: payer.publicKey, pool, proposal: settings,
  }).rpc()
  const staged = await state()
  assert(staged.rebateRate.isZero() && staged.rebateCap.isZero())
  assert(staged.pendingRebateRate.eqn(250_000) && staged.pendingRebateCap.eq(units(3)))
  for (const [candidate, proposal] of [[leaver, leaverAdmission], [small, smallAdmission]]) {
    await program.methods.executeAdmitMember().accounts({
      global, pool, proposal, payer: payer.publicKey, inviterMember: creator.member, candidateMember: candidate.member,
    }).rpc()
  }
  await pass(spend, [creator])
  const duplicate = mode === 'scan' ? await propose({ approveWithdrawal: { request } }) : null
  const close = await propose({ closePool: {} })
  const eviction = mode === 'escrow'
    ? await propose({ evictMember: { member: small.member } }, [meta(small.member)])
    : null
  await deposit(creator)
  await deposit(leaver)
  await deposit(small)
  await roll([small, leaver, creator])
  const updated = await state()
  assert(updated.rebateRate.eqn(250_000) && updated.rebateCap.eq(units(3)))
  if (duplicate) await pass(duplicate, [creator], false)
  await pass(close, [creator, leaver])
  if (eviction) await pass(eviction, [creator])
  for (const member of [creator, leaver]) await deposit(member)
  await roll([small, leaver, creator], duplicate ? 2 : 1)
  const delayed = await program.account.rolloverProgress.fetch(progress)
  assert(delayed.delayedApprovals.eqn(duplicate ? 1 : 0))
  assert(delayed.dueAmount.eq(units(45)))
  assert(delayed.withdrawalReserve.eq(units(45)))
  assert((await state()).withdrawalReserve.isZero())
  assert.deepEqual((await program.account.withdrawalRequest.fetch(request)).status, { spent: {} })
  assert.deepEqual((await program.account.proposal.fetch(spend)).state, { executed: {} })
  if (duplicate) {
    const approval = await program.account.proposal.fetch(duplicate)
    assert.deepEqual(approval.state, { executable: {} })
    assert(approval.executableAfter.eq(delayed.cutoff))
    const { currentCycle } = await state()
    const scan = (cursor, accounts) => program.methods.scanRolloverWithdrawals(new BN(0), new BN(cursor), currentCycle)
      .accounts({ pool, progress, vault, inventory, cranker: creator.wallet })
      .remainingAccounts(accounts.map(key => meta(key, true)))
      .signers([creator.signer]).rpc()
    const prefix = [spend]
    await assert.rejects(scan(0, [smallAdmission]), /InvalidRolloverProposal/)
    await scan(0, prefix)
    const partial = await program.account.rolloverProgress.fetch(progress)
    assert(partial.scanCursor.eqn(1) && partial.dueAmount.isZero())
    assert.deepEqual(partial.phase, { proposals: {} })
    assert.equal(partial.withdrawalsFunded, null)
    assert.equal((await state()).scanningWithdrawals, true)
    await assert.rejects(scan(0, [leaverAdmission]), /InvalidRolloverProgress/)
    await assert.rejects(program.methods.executeClosePool()
      .accounts({ caller: payer.publicKey, global, pool, proposal: close, vault }).rpc(), /CycleRollRequired/)
    const cycleElectorate = pda(seed('cycle-electorate'), pool.toBuffer(), number(currentCycle))
    await assert.rejects(program.methods.testRollCycle()
      .accounts({ pool, vault, progress, cranker: payer.publicKey, cycleElectorate }).rpc(), /IncompleteWithdrawalScan/)
    const before = await balance(vault)
    await roll([small, leaver, creator], 1)
    const checked = await program.account.rolloverProgress.fetch(progress)
    assert(checked.dueRequests.isZero() && checked.dueAmount.isZero())
    assert.equal(checked.withdrawalsFunded, true)
    assert(checked.scanCursor.eq(checked.scanBound))
    assert.equal(before - await balance(vault), 2_000_000n)
    assert(checked.lastRebatePaid.eq(units(2)))
    return
  }
  await deposit(small, 2)
  if (eviction) {
    // Omit the destination to force escrow through the actual eviction handler.
    await program.methods.executeEvictMember().accounts({
      caller: payer.publicKey, global, pool, vault, proposal: eviction, targetMember: small.member,
      prevMember: null, targetUsdc: null,
    }).rpc()
    assert.deepEqual((await program.account.member.fetch(small.member)).status, { evicted: {} })
  } else {
    await program.methods.leavePool().accounts({
      global, pool, vault, member: leaver.member, user: leaver.wallet, userUsdc: leaver.usdc, prevMember: null,
    }).signers([leaver.signer]).rpc()
    await roll([small, leaver, creator], 1)
    assert.deepEqual((await program.account.member.fetch(leaver.member)).status, { exited: {} })
  }
  const closeNow = () => program.methods.executeClosePool()
    .accounts({ caller: payer.publicKey, global, pool, proposal: close, vault }).rpc()
  if (eviction) await closeNow()
  else await assert.rejects(closeNow(), /PoolIsClosing/)
  const expectedVault = eviction ? 35_750_000n : 34_000_000n
  assert.equal(await balance(vault), expectedVault)
  const settled = await state()
  assert(settled.isClosing && settled.closingVaultBasis.eq(new BN(expectedVault.toString())))

  if (mode === 'prepare-legacy') {
    await claim(pool, vault, small)
    assert.equal(await balance(vault), 35_000_000n)
    await writeFile(legacyFixturePath, JSON.stringify({
      pool: pool.toBase58(),
      signers: signers.map(signer => Array.from(signer.secretKey)),
    }), { mode: 0o600 })
    return
  }

  const checkEscrow = async amount => {
    const snapshot = await state()
    const target = await program.account.member.fetch(small.member)
    assert.equal(target.claimableSurplusEscrow.toNumber(), amount)
    assert.equal(snapshot.totalEscrowedSurplus.toNumber(), amount)
    assert.equal(snapshot.totalNonConferredCapital.toNumber(), amount)
    assert.equal(snapshot.closingNonConferredBasis.toNumber(), 2_000_000)
  }
  // Make a second claim distinct even when the validator returns the same blockhash.
  const release = (retry = false) => program.methods.claimEvictionRefund().accounts({
    global, pool, vault, member: small.member, memberWallet: small.wallet, userUsdc: small.usdc,
  }).preInstructions(retry ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })] : [])
    .signers([small.signer]).rpc()
  if (eviction) {
    await checkEscrow(2_000_000)
    await tally(pool, vault, [leaver, creator])
    await assert.rejects(() => claim(pool, vault, small), /MemberNotActive/)
  } else {
    assert.deepEqual((await program.account.proposal.fetch(close)).state, { executed: {} })
    await prepare(pool, vault, small, creator)
  }

  // The first rebate is shared three ways. The closing rollover includes
  // two tally entries, and charges its rebate only to the two funded members.
  const benefit = 15_000_000n + 1_250_000n / 3n + (eviction ? 0n : 1_750_000n / 2n)
  const weight = 70_000_000n - 2n * benefit
  const junior = expectedVault - 2_000_000n
  const claims = [[creator, (50_000_000n - benefit) * junior / weight],
    [leaver, (20_000_000n - benefit) * junior / weight], [small, 2_000_000n]]
  for (const index of order) {
    const [member, expected] = claims[index]
    const before = await balance(member.usdc)
    if (eviction && member === small) {
      await release()
      await checkEscrow(0)
    } else {
      await claim(pool, vault, member)
    }
    assert.equal(await balance(member.usdc) - before, expected)
  }
  assert.equal(await balance(vault), expectedVault - claims.reduce((sum, [, value]) => sum + value, 0n))
  if (eviction) await assert.rejects(() => release(true), /NoRefundOwed/)
  await assert.rejects(() => claim(pool, vault, leaver), /ClosureRefundAlreadyClaimed/)
}

if (mode === 'verify-migration') {
  const legacy = await load(legacyFixturePath)
  const pool = new PublicKey(legacy.pool)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const [creator, leaver, small] = membersForPool(pool, legacy.signers.map(key => Keypair.fromSecretKey(Uint8Array.from(key))))
  await assert.rejects(() => tally(pool, vault, [small, creator]), /ClosureClaimsMigrationRequired/)
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
  const [programData] = PublicKey.findProgramAddressSync([program.programId.toBuffer()], loader)
  const migrate = authority => program.methods.migrateClosureClaims(units(5)).accounts({
    pool, programData, upgradeAuthority: authority.publicKey,
  }).signers([authority]).rpc()
  await assert.rejects(() => migrate(leaver.signer), /Unauthorized/)
  await migrate(payer)
  await assert.rejects(() => migrate(payer), /ClosureClaimsAlreadyInitialized/)
  await prepare(pool, vault, small, creator)
  await assert.rejects(() => claim(pool, vault, small), /ClosureRefundAlreadyClaimed/)
  for (const [member, expected] of [[leaver, 4_375_000n], [creator, 30_625_000n]]) {
    const before = await balance(member.usdc)
    await claim(pool, vault, member)
    assert.equal(await balance(member.usdc) - before, expected)
  }
  assert.equal(await balance(vault), 0n)
  console.log('Localnet upgrade preserved the completed senior refund and paid the remaining active and exited claims.')
} else {
  const signers = [Keypair.generate(), Keypair.generate(), Keypair.generate()]
  for (const signer of signers) {
    const { address } = await getOrCreateAssociatedTokenAccount(connection, payer, mint, signer.publicKey)
    await mintTo(connection, payer, mint, address, payer, mode === 'funding' ? 800_000_000n : 200_000_000n)
  }
  await provider.sendAndConfirm(new Transaction().add(...signers.map(({ publicKey }) =>
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: publicKey, lamports: mode === 'scan' || mode === 'funding' ? 500_000_000 : 100_000_000 }),
  )))
  if (mode === 'terminal') {
    await verifyRefundOrder([], signers, 100)
  } else if (mode === 'funding') {
    for (const budget of [100, 110, 111, 112]) await verifyRefundOrder([], signers, budget)
  } else if (mode === 'scan') {
    await verifyRefundOrder([], signers)
    console.log('Withdrawal scan resumed with another cranker and counted duplicate approvals once.')
  } else if (mode === 'escrow') {
    await verifyRefundOrder([0, 1, 2], signers)
    await verifyRefundOrder([2, 1, 0], signers)
    console.log('Eviction escrow and both junior claims paid in full in either order.')
  } else {
    await verifyRefundOrder([0, 2, 1], signers)
    if (mode !== 'prepare-legacy') {
      await verifyRefundOrder([1, 2, 0], signers)
      console.log('Localnet closure SPL transfers matched in both claim orders, including the exited claim and senior-only refund.')
    }
  }
}
