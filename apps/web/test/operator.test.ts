import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { PublicKey } from '@solana/web3.js'
import { fetchOperatorState } from '../../../extensions/comfi-mcp/src/rollover.ts'
import { buildGovernanceTransaction, decodeProposal, decodeVotingMember, decodeWithdrawal, standaloneProof, type GovernanceSnapshot } from '../src/governance.ts'
import { actionRecorded, buildOperatorTransaction, closureState, type OperatorAction } from '../src/operator.ts'
import { poolFromAccount } from '../src/solana.ts'
import { operatorRecords } from './fixtures/operator.ts'
import { creator, poolAddress } from './fixtures/pool.ts'
import { programId, proposalAddress, proposalBytes, memberBytes, memberAddress } from './fixtures/governance.ts'

async function snapshot(won = false) {
  const f = operatorRecords(won), program = new PublicKey(programId)
  const operator = await fetchOperatorState({
    getProgramAccounts: async (_: PublicKey, config: {filters: {dataSize?: number}[]}) =>
      (config.filters[0].dataSize ? [f.rebate] : f.records).map(v => ({pubkey: new PublicKey(v.pubkey), account: {data: v.bytes, owner: program}})),
  } as never, program, poolAddress)
  return {
    pool: poolFromAccount(poolAddress, f.pool.toString('base64'), '100000000'),
    operator, now: f.now, members: [decodeVotingMember(memberAddress, memberBytes(), 9n)],
    proposals: [decodeProposal(proposalAddress, proposalBytes(0,2))],
    withdrawals: [decodeWithdrawal(proposalAddress, f.request)], receipts: [],
  } satisfies GovernanceSnapshot
}
function instruction(s: GovernanceSnapshot, op: OperatorAction, wallet = creator) {
  const ix = buildOperatorTransaction(programId, wallet, s, op).instructions.at(-1)!
  assert.deepEqual(ix.data.subarray(0,8), createHash('sha256').update('global:' + op.kind).digest().subarray(0,8))
  return ix
}

test('closure uses historical eligibility and rejects duplicate or redirected votes even while rolling', async () => {
  const s = await snapshot(), vote = {kind: 'vote_closure', sequence: 2n, approve: true} as const
  const member = s.members[0]
  member.status = 'Exited'
  assert.equal(closureState(s, creator).canVote, false)
  member.closureHistory = [{version: 7n, funded: true, contributor: true}]
  const ix = instruction(s, vote)
  assert.equal(ix.keys[3].pubkey.toBase58(), memberAddress)
  assert.equal(ix.keys[4].pubkey.toBase58(), s.operator.ballot!.address)
  assert.equal(ix.data[8], 1)
  assert.throws(() => instruction(s, {...vote, sequence: 1n}), /Closure vote unavailable/)
  s.operator.votes.push({ ...s.operator.ballot!, wallet: creator, approve: true })
  assert.equal(actionRecorded(s, s, creator, vote), true)
  assert.throws(() => instruction(s, vote), /already recorded/)
  s.operator.ballot!.result = 'Lost'
  const open = instruction(s, {kind:'open_closure_ballot', sequence:3n})
  assert.equal(open.keys[6].pubkey.toBase58(), s.operator.ballot!.address)
  assert.equal(open.data.readBigUInt64LE(8), 3n)
})

test('the winning mirror enables checkpoint recovery at the deadline even before finalization', async () => {
  const s = await snapshot(true)
  const op = {kind:'recover_closure', transition:3n, batch:4n} as const
  s.now--
  assert.throws(() => instruction(s, op), /premature/)
  s.now++
  assert.equal(closureState(s).queuedBoundary, 3n)
  assert.equal(instruction(s, {kind:'finalize_closure_ballot', sequence:2n}).keys.length, 4)
  const recover = instruction(s, op, proposalAddress)
  assert.equal(recover.data.readBigUInt64LE(18), 9n)
  assert.equal(recover.data.readBigUInt64LE(26), 4n)
  s.operator.control!.batch++
  assert.throws(() => instruction(s, op), /checkpoint changed/)
})

test('any wallet can deliver accepted liabilities and earned rebates once, including after closure', async () => {
  const s = await snapshot(true)
  s.pool.metrics.isClosing = true
  const op = {kind:'settle_withdrawal', index:0n} as const
  const pay = instruction(s, op, proposalAddress)
  assert.equal(pay.keys[8].pubkey.toBase58(), creator)
  assert.equal(pay.keys[10].pubkey.toBase58(), proposalAddress)
  s.operator.budgets[0].decision = 'Staging'
  assert.throws(() => instruction(s, op), /No accepted outstanding liability/)
  s.operator.budgets[0].decision = 'Accepted'
  s.operator.liabilities[0].paid = true
  assert.equal(actionRecorded(s, s, creator, op), true)
  assert.throws(() => instruction(s, op), /No accepted outstanding liability/)
  const collect = {kind:'collect_rebate', transition:2n} as const
  const rebate = instruction(s, collect, proposalAddress)
  const [setup, delivery] = buildOperatorTransaction(programId, proposalAddress, s, collect).instructions
  assert.equal(setup.programId.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
  assert.deepEqual([...setup.data], [1])
  assert.equal(setup.keys[0].pubkey.toBase58(), proposalAddress)
  assert.ok(setup.keys[1].pubkey.equals(delivery.keys[6].pubkey))
  assert.equal(setup.keys[2].pubkey.toBase58(), s.operator.rebates[0].cranker)
  assert.equal(rebate.keys[3].pubkey.toBase58(), s.operator.rebates[0].address)
  s.operator.rebates[0].paid = true
  assert.throws(() => instruction(s, collect), /No earned rebate/)
})

test('proposal creation binds the request and finite execution terms and supplies ordered standalone evidence', async () => {
  const s = await snapshot()
  s.pool.metrics.scanningWithdrawals = false
  s.withdrawals[0].status = 'Pending'
  const op = {kind:'create', action:{kind:'ApproveWithdrawal', request:proposalAddress}, policy:{blocking:false, deferCycles:366, reproposeAfter:1}} as const
  const ix = buildGovernanceTransaction(programId, creator, s, op).instructions[0]
  assert.equal(ix.keys[5].pubkey.toBase58(), proposalAddress)
  assert.deepEqual([...ix.data.subarray(-7)], [0,1,110,1,1,1,0])
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, {...op, policy:{...op.policy, blocking:true}}), /Only nonfinancial/)
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, {...op, policy:{...op.policy, deferCycles:367}}), /1–366/)
  const later = {...decodeProposal(memberAddress, proposalBytes(5,2)), id:1n}
  assert.equal(standaloneProof({...s, proposals: []}, later), 'Incomplete earlier proposal history. Wait for rollover.')
  assert.deepEqual(standaloneProof(s, later), [proposalAddress])
  s.proposals[0] = {...later, id:0n}
  assert.equal(standaloneProof(s, later), 'Resolve earlier proposal #0 first')
})

test('closure revisions sign the receipt revision and use current published eligibility', async () => {
  const s = await snapshot()
  const pool = operatorRecords(false, true).pool
  s.pool = poolFromAccount(poolAddress, pool.toString('base64'), '100000000')
  const action = { kind: 'vote_closure', sequence: 2n, approve: false } as const
  const prior = { ...s.operator.ballot!, wallet: creator, approve: true, revision: 2n }
  s.operator.votes.push(prior)
  const ix = buildOperatorTransaction(programId, creator, s, action).instructions[0]
  assert.deepEqual(ix.data.subarray(0, 8), createHash('sha256').update('global:revise_closure').digest().subarray(0, 8))
  assert.equal(ix.data.readBigUInt64LE(9), 2n)
  assert(ix.keys[3].isWritable)
  prior.revision = 0n
  assert.throws(() => buildOperatorTransaction(programId, creator, s, action), /Missing closure revision/)
  s.members[0].status = 'Exited'
  assert.equal(closureState(s, creator).canVote, false)
  s.operator.ballot!.result = 'Lost'
  s.operator.ballot!.nominator = creator
  assert.equal(closureState(s, creator).canOpen, false)
  s.operator.ballot!.nominator = proposalAddress
  assert.equal(closureState(s, creator).canOpen, true)
})

test('published benefit, objection rights and next nomination are independent', async () => {
  const s = await snapshot()
  s.pool = poolFromAccount(poolAddress, operatorRecords(false, true).pool.toString('base64'), '100000000')
  const m = s.members[0], ballot = s.operator.ballot!
  ballot.nominator = proposalAddress
  const metrics = s.pool.metrics
  metrics.cumulativeBenefitPerMember = 25_000_000n * 1_000_000_000_000n
  assert.equal(closureState(s, creator).unrealized, 2_000_000n)
  assert(closureState(s, creator).canVote)
  m.status = 'Exited'
  assert(!closureState(s, creator).canVote)
  assert(closureState(s, creator).canNominateNext)
  assert(!closureState(s, creator).canOpen)
  s.now = ballot.deadline
  metrics.ballot.winningDeadline = 0n
  Object.assign(metrics.closureTally!, { fundedNo: 1, fundedYes: 0 })
  assert(closureState(s, creator).canOpen)
  const open = { kind: 'open_closure_ballot', sequence: ballot.sequence } as const
  assert.equal(actionRecorded(s, s, creator, open), false)
  ballot.nominator = creator
  assert.equal(actionRecorded(s, s, creator, open), true)
  assert(!closureState(s, creator).canOpen)
  m.closureClaimed = true
  assert.equal(closureState(s, creator).unrealized, 0n)
  m.claimableSurplusEscrow = 1n
  assert.equal(closureState(s, creator).unrealized, 1n)
  m.surplusAmount = m.totalContributions + 1n
  assert.throws(() => closureState(s, creator), /Surplus exceeds contributions/)
  s.now = -1n
  assert.throws(() => closureState(s, creator), /Invalid closure clock/)
})

test('invalid closure claim phases and malformed member images fail closed', () => {
  const f = operatorRecords(false, true)
  f.pool[752] = 3
  assert.throws(() => poolFromAccount(poolAddress, f.pool.toString('base64'), '0'), /Invalid closure tally state/)
  assert.throws(() => decodeVotingMember(memberAddress, memberBytes().subarray(0, 317), 9n), /unsupported Member/)
})
