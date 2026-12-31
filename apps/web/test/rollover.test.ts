import test from 'node:test'
import assert from 'node:assert/strict'
import { PublicKey } from '@solana/web3.js'
import { decodeOutcome, decodeRolloverProgress, fetchOutcomes, readProgress, rolloverPhases } from '../../../extensions/comfi-mcp/src/rollover.ts'
import { decodeProposal, decodeVotingMember, decodeWithdrawal } from '../src/governance.ts'
import { actionReview, forecastRollover } from '../src/rollover.ts'
import { poolFromAccount } from '../src/solana.ts'
import { memberAddress, memberBytes, programId, proposalAddress, proposalBytes, withdrawalBytes, writer } from './fixtures/governance.ts'
import { creator, poolAddress, poolBytes } from './fixtures/pool.ts'

test('all progress phases decode with frozen and completed amounts kept separate', () => {
  const w = writer('RolloverProgress')
  w.key(poolAddress); w.byte(1); w.byte(0); w.u32(1); w.u32(2); w.byte(0)
  for (const n of [7, 1, 0, 1, 9, 100]) w.u64(BigInt(n))
  w.u32(2)
  for (const n of [7, 200, 0, 1, 7, 1]) w.u64(BigInt(n))
  w.byte(1)
  for (const n of [8, 99, 1, 25, 4, 9, 7, 2, 102, 1, 0, 0, 100, 1, 2, 0]) w.u64(BigInt(n))
  w.byte(1); w.byte(1); w.byte(0); w.byte(1); w.u64(5n)
  w.byte(1); w.u64(6n); w.u64(6n); w.u64(0n); w.byte(1); w.key(creator)
  w.u32(3); w.u32(2); w.byte(0); w.byte(1)
  const data = Buffer.concat([w.result()], 1452)
  const owner = new PublicKey(programId)
  const pubkey = PublicKey.findProgramAddressSync([Buffer.from('rollover'), new PublicKey(poolAddress).toBuffer()], owner)[0]
  const account = { owner, data }
  for (const [i, phase] of rolloverPhases.entries()) {
    data[41] = i
    const state = readProgress(owner, poolAddress, [{ pubkey, account }])!
    assert.equal(state.phase, phase)
    assert.equal(state.dueAmount, (1n << 64n) + 102n)
    assert.equal(state.nextFailure, 5n)
    assert.equal(state.plannedOperations, 6n)
    assert.equal(state.reservedRebate, 6n)
    assert.equal(state.lastRebatePaid, 99n)
    assert.equal(state.lastCompletedCycle, 8n)
    assert.equal(state.planNext, creator)
    assert.equal(state.plannedClose, true)
  }
  assert.throws(() => readProgress(owner, poolAddress, [{ pubkey: owner, account }]), /Invalid rollover progress account/)
  assert.throws(() => decodeRolloverProgress(data, creator), /another pool/)
  assert.throws(() => decodeRolloverProgress(data.subarray(0, -1), poolAddress), /Truncated/)
  data[41] = 255
  assert.throws(() => decodeRolloverProgress(data, poolAddress), /Invalid governance enum tag/)
})

test('outcome reason and successor are scoped to the immutable approval', async () => {
  const expected = { approval: proposalAddress, request: memberAddress }
  const w = writer('WithdrawalOutcome')
  w.key(proposalAddress); w.key(memberAddress); w.u64(3n); w.byte(1); w.byte(1); w.key(creator)
  const data = w.result()
  assert.deepEqual(decodeOutcome(data, expected), { ...expected, endingCycle: 3n, reason: 'InvalidDestination', successor: creator })
  assert.throws(() => decodeOutcome(data, { ...expected, request: creator }), /does not match approval/)
  data[80] = 4; data[81] = 0
  assert.equal(decodeOutcome(data, expected).reason, 'PoolClosed')
  assert.equal(decodeOutcome(data, expected).successor, null)
  await assert.rejects(fetchOutcomes({ getMultipleAccountsInfo: async () => [{ owner: new PublicKey(creator), data }] } as never,
    new PublicKey(programId), [expected]), /Invalid withdrawal outcome owner/)
})

test('action links pin the wallet and choose a review screen without signing', () => {
  assert.deepEqual(actionReview(`?comfiAction=vote&wallet=${creator}&pool=${poolAddress}&choice=no&proposalId=0`),
    { action: 'vote', pool: poolAddress, wallet: creator, proposal: '0', tab: 'proposals' })
  assert.equal(actionReview(`?comfiAction=roll_cycle&pool=${poolAddress}`)?.tab, 'proposals')
  assert.equal(actionReview(`?comfiAction=leave_pool&pool=${poolAddress}`)?.tab, 'people')
  assert.throws(() => actionReview('?comfiAction=spend'), /Unsupported/)
  assert.throws(() => actionReview(`?comfiAction=vote&pool=${poolAddress}&proposalId=0`), /Invalid vote/)
  assert.throws(() => actionReview(`?comfiAction=execute_proposal&pool=${poolAddress}&proposalId=-1`), /Invalid proposal ID/)
})

test('next rollover forecast deduplicates, honors funding priority, and stops during scans', () => {
  const pool = poolFromAccount(poolAddress, poolBytes({ locked: false }).toString('base64'), '35000000')
  const request = decodeWithdrawal(proposalAddress, withdrawalBytes())
  const approval = { ...decodeProposal(proposalAddress, proposalBytes(1, 2)), executableCycle: 9n }
  const snapshot = { pool, proposals: [approval, { ...approval, id: 1n }], members: [decodeVotingMember(memberAddress, memberBytes(), 9n)],
    withdrawals: [request], receipts: [], now: 1790000000n }
  assert.equal(forecastRollover(snapshot)?.operations, 2n)
  assert.equal(forecastRollover(snapshot)?.shortfall, true)
  pool.vaultBalanceAtomic += pool.metrics.withdrawalReserve
  assert.equal(forecastRollover(snapshot)?.operations, 3n)
  assert.equal(forecastRollover(snapshot)?.rebate, 0n)
  pool.vaultBalanceAtomic += 750000n
  assert.equal(forecastRollover(snapshot)?.rebate, 750000n)
  pool.metrics.scanningWithdrawals = true
  assert.equal(forecastRollover(snapshot), null)
  pool.metrics.scanningWithdrawals = false
  approval.pool = creator
  assert.throws(() => forecastRollover(snapshot), /another pool/)
})

test('SOL history separates request rent and fee from the matching rollover transfer', async () => {
  const { withdrawalHistory } = await import('../src/withdrawal-history.ts')
  const { toBase58 } = await import('../src/solana.ts')
  const { createHash } = await import('node:crypto')
  const request = decodeWithdrawal(proposalAddress, withdrawalBytes({ status: 1 }))
  const transaction = (signature: string, name: string, addresses: string[]) => ({
    meta: { fee: 5000, preBalances: [10, 0], postBalances: [5, 100], innerInstructions: [{
      index: 0, instructions: [{ program: 'spl-token', programId: new PublicKey(creator), parsed: {
        type: 'transfer', info: { source: memberAddress, destination: creator, amount: '5000000' },
      } }],
    }] },
    transaction: { signatures: [signature], message: {
      accountKeys: [creator, proposalAddress].map(key => ({ pubkey: new PublicKey(key), writable: true })),
      instructions: [{ programId: new PublicKey(programId), accounts: addresses.map(a => new PublicKey(a)),
        data: toBase58(createHash('sha256').update('global:' + name).digest().subarray(0, 8)) }],
    } },
  })
  const txs = [
    transaction('one', 'request_withdrawal', [creator, poolAddress, memberAddress, proposalAddress]),
    transaction('two', 'settle_withdrawal', [poolAddress, creator, creator, creator, creator, proposalAddress, creator, memberAddress, creator, creator, creator]),
  ]
  const rpc = { getSignaturesForAddress: async () => [{ signature: 'one' }, { signature: 'two' }], getParsedTransactions: async () => txs }
  const history = await withdrawalHistory(rpc as never, programId, request, memberAddress)
  assert.deepEqual(history.request, { fee: 5000, signature: 'one', payer: creator, rent: 100 })
  assert.deepEqual(history.rollover, { fee: 5000, signature: 'two', payer: creator })
  assert.equal((await withdrawalHistory(rpc as never, programId, request, creator)).rollover, undefined)
  txs[0].transaction.signatures[0] = 'stale'
  await assert.rejects(withdrawalHistory(rpc as never, programId, request, memberAddress), /Unexpected withdrawal transaction signature/)
  txs.pop()
  await assert.rejects(withdrawalHistory(rpc as never, programId, request, memberAddress), /Incomplete withdrawal history/)
})
