import assert from 'node:assert/strict'
import test from 'node:test'
import { estimateRolloverFunding as estimate } from '../../shared/rollover-funding.ts'

const usdc = 1_000_000n
const base = {
  vault: 112n * usdc, conferred: 112n * usdc, nonConferred: 0n, otherReserves: 0n,
  fundedMembers: 4n, otherOperations: 6n, rate: usdc / 4n, cap: 3n * usdc,
  withdrawals: new Map([['member', { amount: 60n * usdc }], ['automation', { amount: 50n * usdc }]]),
}

test('ADR 0010 collective funding and rebate are independent of request order', () => {
  for (const withdrawals of [base.withdrawals, new Map([...base.withdrawals].reverse())]) {
    for (const [balance, paid, operations, rebate] of [
      [100n, 0n, 6n, 1_500_000n], [110n, 110n, 8n, 0n],
      [111n, 110n, 8n, 0n], [112n, 110n, 8n, 2n * usdc],
    ]) {
      const vault = balance * usdc
      assert.deepEqual(estimate({ ...base, withdrawals, vault }), {
        spendable: vault, due: 110n * usdc, shortfall: paid === 0n,
        withdrawalReserve: paid * usdc, withdrawalPaid: paid * usdc, operations,
        calculatedRebate: operations * base.rate, rebate, unallocated: vault - paid * usdc - rebate,
      })
    }
  }
})

test('release verified failures only after the collective check', () => {
  const withdrawals = new Map([
    ['member', { amount: 60n * usdc, verifiedFailure: true }],
    ['automation', { amount: 50n * usdc }],
  ])
  const plan = estimate({ ...base, withdrawals })
  assert.equal(plan.withdrawalReserve, 110n * usdc)
  assert.equal(plan.withdrawalPaid, 50n * usdc)
  assert.equal(plan.operations, 7n)
  assert.equal(plan.rebate, 1_750_000n)
  assert.equal(estimate({ ...base, withdrawals, vault: 100n * usdc }).withdrawalPaid, 0n)
})

test('protect capital and pay no expenses without ending beneficiaries', () => {
  for (const change of [{ nonConferred: 3n * usdc }, { conferred: 109n * usdc }, { otherReserves: 3n * usdc }]) {
    assert.equal(estimate({ ...base, ...change }).spendable, 109n * usdc)
  }
  for (const change of [{ fundedMembers: 0n }, { nonConferred: base.vault + 1n }, { otherReserves: base.vault }]) {
    const plan = estimate({ ...base, ...change })
    assert.equal(plan.withdrawalPaid, 0n)
    assert.equal(plan.rebate, 0n)
  }
})

const max = 2n ** 64n - 1n
test('count closure entries before fixing the rebate and cap widened products', () => {
  for (const change of [{ cap: 0n }, { rate: 0n }]) assert.equal(estimate({ ...base, ...change }).rebate, 0n)
  const closing = { ...base, withdrawals: new Map<string, { amount: bigint }>(), otherOperations: 16n }
  assert.equal(estimate({ ...closing, otherOperations: 11n }).rebate, 2_750_000n)
  assert.equal(estimate({ ...closing, otherOperations: 12n }).rebate, base.cap)
  assert.equal(estimate({ ...closing, vault: base.cap - 1n }).rebate, 0n)
  assert.equal(estimate(closing).rebate, base.cap)
  assert.equal(estimate({ ...closing, rate: max, otherOperations: max }).rebate, base.cap)
  assert.equal(estimate({ ...closing, withdrawals: new Map([['a', { amount: max }], ['b', { amount: 1n }]]) }).due, max + 1n)
})

test('reject malformed amounts and invalid operation counts', () => {
  assert.throws(() => estimate({ ...base, rate: -1n }), /rate must be an unsigned 64-bit bigint/)
  assert.throws(() => estimate({ ...base, cap: max + 1n }), /cap must be an unsigned 64-bit bigint/)
  assert.throws(() => estimate({ ...base, withdrawals: new Map([['a', { amount: 0n }]]) }), /Withdrawal amount must be positive/)
  assert.throws(() => estimate({ ...base, otherOperations: 0n }), /Include the cycle advance in otherOperations/)
  assert.throws(() => estimate({ ...base, otherOperations: max }), /Operation count must be an unsigned 64-bit bigint/)
})

test('reject malformed request keys and failure flags from JavaScript clients', () => {
  const blank = new Map([[' ', { amount: 1n }]])
  assert.throws(() => estimate({ ...base, withdrawals: blank }), /Missing withdrawal request key/)
  const malformed = new Map([['member', { amount: 1n, verifiedFailure: 'false' }]])
  // @ts-expect-error Exercise runtime validation for untyped callers.
  assert.throws(() => estimate({ ...base, withdrawals: malformed }), /verifiedFailure must be a boolean/)
})
