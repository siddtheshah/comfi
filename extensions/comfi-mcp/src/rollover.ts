import { PublicKey, type Connection } from '@solana/web3.js'

export const DISCRIMINATORS = {
  Proposal: [26, 94, 189, 187, 116, 136, 53, 33],
  Member: [54, 19, 162, 21, 29, 166, 17, 198],
  WithdrawalRequest: [242, 88, 147, 173, 182, 62, 229, 193],
  RolloverProgress: [114, 137, 166, 42, 46, 159, 0, 238],
  WithdrawalOutcome: [64, 115, 145, 30, 160, 232, 40, 180],
  VoteReceipt: [104, 20, 204, 252, 45, 84, 37, 195],
} as const

export class AccountReader {
  offset = 8
  view: DataView
  bytes: Uint8Array

  constructor(bytes: Uint8Array, name: keyof typeof DISCRIMINATORS) {
    this.bytes = bytes
    if (!DISCRIMINATORS[name].every((v, i) => bytes[i] === v)) {
      throw new Error(`Invalid ${name} discriminator`)
    }
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  remaining(): number {
    return this.bytes.length - this.offset
  }

  take(n: number): number {
    const start = this.offset
    if (start + n > this.bytes.length) throw new Error('Truncated governance account.')
    this.offset += n
    return start
  }

  u8(): number {
    return this.view.getUint8(this.take(1))
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true)
  }

  u64(): bigint {
    return this.view.getBigUint64(this.take(8), true)
  }

  i64(): bigint {
    return this.view.getBigInt64(this.take(8), true)
  }

  key(): string {
    return new PublicKey(this.bytes.subarray(this.take(32), this.offset)).toBase58()
  }

  hex32(): string {
    return Array.from(this.bytes.subarray(this.take(32), this.offset))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
  }

  enum<T>(values: readonly T[]): T {
    const value = values[this.u8()]
    if (value === undefined) throw new Error('Invalid governance enum tag.')
    return value
  }

  bool(): boolean {
    return this.enum([false, true] as const)
  }

  mode(): 'on_deadline' | 'threshold_met' {
    return this.enum(['on_deadline', 'threshold_met'] as const)
  }

  optionU64() { return this.bool() ? this.u64() : null }

  optionKey(): string | null {
    return this.bool() ? this.key() : null
  }
}

export const rolloverPhases = [
  'Idle', 'Proposals', 'Shortfall', 'Members', 'Completed', 'Payments', 'Outcomes',
  'Actions', 'Planning', 'Closure', 'Completion', 'Terminal',
] as const

const failureTags = ['Shortfall', 'InvalidDestination', 'MemberIneligible', 'AutomationUnauthorized', 'PoolClosed'] as const
export const failureReasons = {
  Shortfall: 'The pool could not fund all due withdrawals.',
  InvalidDestination: 'The recorded recipient account was invalid.',
  MemberIneligible: 'The requester was no longer eligible.',
  AutomationUnauthorized: 'The automation was no longer authorized.',
  PoolClosed: 'The pool closed before the approval became payable.',
} satisfies Record<typeof failureTags[number], string>

export function decodeWithdrawal(address: string, bytes: Uint8Array) {
  new PublicKey(address)
  const r = new AccountReader(bytes, 'WithdrawalRequest')
  const pool = r.key(), id = r.u64(), requester = r.key(), recipient = r.key(), amount = r.u64()
  const justificationHash = r.hex32(), requiresProposal = r.bool()
  const status = r.enum(['Pending', 'Spent', 'Cancelled', 'FundingFailed', 'PaymentFailed'] as const)
  r.u8() // bump
  const lastDueCycle = r.optionU64(), installation = r.optionKey()
  r.optionU64() // transient payment link
  const retryProposal = r.optionU64()
  const failure = r.bool() ? r.enum(failureTags) : null
  return { address, pool, id, requester, recipient, amount, justificationHash, requiresProposal, status,
    lastDueCycle, installation, retryProposal, failure }
}

export function decodeRolloverProgress(bytes: Uint8Array, pool: string) {
  const r = new AccountReader(bytes, 'RolloverProgress')
  if (r.key() !== pool) throw new Error('Rollover belongs to another pool')
  const active = r.bool(), phase = r.enum(rolloverPhases)
  const governanceVoters = r.u32(), closureVoters = r.u32(), locked = r.bool()
  const scanBound = r.u64(), retainedCount = r.u64(), blockedCount = r.u64(), readyCount = r.u64()
  const endingCycle = r.u64(), cutoff = r.i64(), fundedMembers = r.u32()
  const upperBound = r.u64(), spendable = r.u64(), timelockSeconds = r.i64(), executionDelay = r.u64()
  const nextUnindexed = r.u64(), unresolvedCount = r.u64(), lastCompletedCycle = r.optionU64()
  const lastRebatePaid = r.u64(), rebateRate = r.u64(), rebateCap = r.u64()
  const pendingOperations = r.u64(), lastCompletedOperations = r.u64(), scanCursor = r.u64()
  const dueRequests = r.u64(), dueAmount = r.u64() + (r.u64() << 64n)
  const delayedApprovals = r.u64(), invalidApprovals = r.u64(), withdrawalReserve = r.u64()
  const failedRequests = r.u64(), failedAmount = r.u64() + (r.u64() << 64n)
  const withdrawalsFunded = r.bool() ? r.bool() : null
  const nextPayment = r.optionU64(), nextFailure = r.optionU64()
  const plannedOperations = r.optionU64(), reservedRebate = r.u64(), workCursor = r.u64()
  const planNext = r.optionKey(), planActive = r.u32(), planFunded = r.u32()
  const votedClose = r.bool(), plannedClose = r.bool()
  return { active, phase, governanceVoters, closureVoters, locked, scanBound, retainedCount, blockedCount,
    readyCount, endingCycle, cutoff, fundedMembers, upperBound, spendable, timelockSeconds, executionDelay,
    nextUnindexed, unresolvedCount, lastCompletedCycle, lastRebatePaid, rebateRate, rebateCap,
    pendingOperations, lastCompletedOperations, scanCursor, dueRequests, dueAmount, delayedApprovals,
    invalidApprovals, withdrawalReserve, failedRequests, failedAmount, withdrawalsFunded,
    nextPayment, nextFailure, plannedOperations, reservedRebate, workCursor,
    planNext, planActive, planFunded, votedClose, plannedClose }
}

export type RolloverProgress = ReturnType<typeof decodeRolloverProgress>
export type Withdrawal = ReturnType<typeof decodeWithdrawal>

function derive(program: PublicKey, seed: string, address: string) {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode(seed), new PublicKey(address).toBytes()], program)[0]
}

export function readProgress(program: PublicKey, pool: string, accounts: ReadonlyArray<{
  pubkey: PublicKey; account: { data: Uint8Array; owner: PublicKey }
}>) {
  if (!accounts.length) return null
  const [{ pubkey, account }] = accounts
  if (accounts.length !== 1 || !pubkey.equals(derive(program, 'rollover', pool)) || !account.owner.equals(program)) {
    throw new Error('Invalid rollover progress account')
  }
  return decodeRolloverProgress(account.data, pool)
}

type FailedApproval = { approval: string; request: string }
export function decodeOutcome(bytes: Uint8Array, expected: FailedApproval) {
  const r = new AccountReader(bytes, 'WithdrawalOutcome')
  const approval = r.key(), request = r.key()
  if (approval !== expected.approval || request !== expected.request) throw new Error('Withdrawal outcome does not match approval')
  const endingCycle = r.u64(), reason = r.enum(failureTags), successor = r.optionKey()
  return { approval, request, endingCycle, reason, successor }
}

export type WithdrawalOutcome = ReturnType<typeof decodeOutcome>

// A request can be retried repeatedly. Read immutable per-approval outcomes
// instead of associating every past failure with the newest retry.
export async function fetchOutcomes(
  connection: Connection, program: PublicKey, failed: FailedApproval[], minContextSlot?: number,
) {
  const outcomes: WithdrawalOutcome[] = []
  for (let start = 0; start < failed.length; start += 100) {
    const batch = failed.slice(start, start + 100)
    const keys = batch.map(({ approval }) => derive(program, 'withdrawal-outcome', approval))
    const records = await connection.getMultipleAccountsInfo(keys, { commitment: 'confirmed', minContextSlot })
    records.forEach((account, i) => {
      // An interrupted rollover can still be writing its outcome records.
      if (!account) return
      if (!account.owner.equals(program)) throw new Error('Invalid withdrawal outcome owner')
      outcomes.push(decodeOutcome(account.data, batch[i]))
    })
  }
  return outcomes
}
