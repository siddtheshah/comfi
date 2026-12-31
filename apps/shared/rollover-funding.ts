// ADR 0011. All monetary values are atomic USDC. Callers supply the complete
// due inventory, keyed by canonical request PDA, from one ending-cycle snapshot.
type FundingSnapshot = {
  vault: bigint
  nonConferred: bigint // includes eviction escrow
  conferred: bigint
  otherReserves: bigint // fixed obligations still inside both vault headroom and conferred capital
  fundedMembers: bigint
  rate: bigint
  cap: bigint
  otherOperations: bigint // includes cycle advance and required tallies, excludes payments
  withdrawals: ReadonlyMap<string, { amount: bigint }>
}

const U64_MAX = (1n << 64n) - 1n

function checkU64(name: string, value: bigint) {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) {
    throw new RangeError(`${name} must be an unsigned 64-bit bigint`)
  }
}

function minimum(a: bigint, b: bigint) {
  return a < b ? a : b
}

/** Preview a closing or continuing rollover. Acceptance commits liabilities even if delivery fails. */
export function estimateRolloverFunding(snapshot: FundingSnapshot) {
  const { vault, nonConferred, conferred, otherReserves, fundedMembers, rate, cap, otherOperations, withdrawals } = snapshot
  for (const [name, value] of Object.entries({
    vault, nonConferred, conferred, otherReserves, fundedMembers, rate, cap, otherOperations,
  })) checkU64(name, value)
  if (otherOperations === 0n) throw new RangeError('Include the cycle advance in otherOperations')

  const available = minimum(vault - nonConferred, conferred) - otherReserves
  const spendable = fundedMembers > 0n && available > 0n ? available : 0n
  let due = 0n
  let paymentUnits = 0n
  for (const [request, { amount }] of withdrawals) {
    if (typeof request !== 'string' || !request.trim()) throw new TypeError('Missing withdrawal request key')
    checkU64('Withdrawal amount', amount)
    if (amount === 0n) throw new RangeError('Withdrawal amount must be positive')
    due += amount
    paymentUnits++
  }

  const shortfall = due > spendable
  const withdrawalReserve = shortfall ? 0n : due
  const operations = otherOperations + (shortfall ? 0n : paymentUnits)
  checkU64('Operation count', operations)
  const calculatedRebate = minimum(cap, rate * operations)
  const remaining = spendable - withdrawalReserve
  const rebate = calculatedRebate <= remaining ? calculatedRebate : 0n
  return {
    spendable, due, shortfall, withdrawalReserve, operations,
    calculatedRebate, rebate, unallocated: remaining - rebate,
  }
}
