import { PublicKey, type Connection } from '@solana/web3.js'

export const DISCRIMINATORS = {
  Budget: [35, 151, 58, 65, 187, 148, 119, 218],
  ClosureBallot: [145, 224, 181, 85, 45, 47, 158, 135],
  ClosureVote: [222, 160, 108, 135, 18, 172, 89, 235],
  Control: [61, 10, 66, 246, 42, 240, 127, 40],
  ExecutionReceipt: [126, 220, 166, 135, 248, 208, 202, 171],
  Liability: [165, 153, 121, 103, 48, 223, 72, 248],
  Rebate: [159, 41, 45, 59, 25, 26, 200, 86],
  Proposal: [26, 94, 189, 187, 116, 136, 53, 33],
  Member: [54, 19, 162, 21, 29, 166, 17, 198],
  WithdrawalRequest: [242, 88, 147, 173, 182, 62, 229, 193],
  RolloverProgress: [114, 137, 166, 42, 46, 159, 0, 238],
  WithdrawalOutcome: [64, 115, 145, 30, 160, 232, 40, 180],
  VoteReceipt: [104, 20, 204, 252, 45, 84, 37, 195],
} as const

// Allocations include padding beyond each variable-length Borsh prefix.
// Older accounts share discriminators and cannot be identified by tag alone.
const ACCOUNT_SIZES: Partial<Record<keyof typeof DISCRIMINATORS, number>> = {
  Proposal: 314, WithdrawalRequest: 226, RolloverProgress: 1452,
  Control: 512, Budget: 256, ClosureBallot: 256, ClosureVote: 128,
  ExecutionReceipt: 256, Liability: 256, Rebate: 129,
}

export class AccountReader {
  offset = 8
  view: DataView
  bytes: Uint8Array

  constructor(bytes: Uint8Array, name: keyof typeof DISCRIMINATORS) {
    this.bytes = bytes
    if (!DISCRIMINATORS[name].every((v, i) => bytes[i] === v)) {
      throw new Error(`Invalid ${name} discriminator`)
    }
    const size = ACCOUNT_SIZES[name]
    const extended = (name === 'Proposal' && bytes.length === 359) || (name === 'RolloverProgress' && bytes.length === 1460)
    if (size && bytes.length !== size && !extended) throw new Error(`Truncated or unsupported ${name} account`)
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

  u16(): number {
    return this.view.getUint16(this.take(2), true)
  }

  u128(): bigint {
    return this.u64() + (this.u64() << 64n)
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
  'Actions', 'Planning', 'Closure', 'Completion', 'Terminal', 'Effects', 'Budget', 'BudgetResults',
] as const

const failureTags = ['Shortfall', 'InvalidDestination', 'MemberIneligible', 'AutomationUnauthorized', 'PoolClosed', 'BudgetRejected'] as const
export const failureReasons = {
  Shortfall: 'The pool could not fund all due withdrawals.',
  InvalidDestination: 'The recorded recipient account was invalid.',
  MemberIneligible: 'The requester was no longer eligible.',
  AutomationUnauthorized: 'The automation was no longer authorized.',
  BudgetRejected: 'The rollover budget was rejected.',
  PoolClosed: 'The pool closed before the approval became payable.',
} satisfies Record<typeof failureTags[number], string>

export function decodeWithdrawal(address: string, bytes: Uint8Array) {
  new PublicKey(address)
  const r = new AccountReader(bytes, 'WithdrawalRequest')
  const pool = r.key(), id = r.u64(), requester = r.key(), recipient = r.key(), amount = r.u64()
  const justificationHash = r.hex32(), requiresProposal = r.bool()
  const status = r.enum(['Pending', 'Spent', 'Cancelled', 'FundingFailed', 'PaymentFailed', 'Outstanding'] as const)
  r.u8() // bump
  const lastDueCycle = r.optionU64(), installation = r.optionKey()
  const nextPayment = r.optionU64()
  const retryProposal = r.optionU64()
  const failure = r.bool() ? r.enum(failureTags) : null
  const liabilityIndex = r.optionU64()
  return { address, pool, id, requester, recipient, amount, justificationHash, requiresProposal, status,
    lastDueCycle, installation, nextPayment, retryProposal, failure, liabilityIndex }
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
  const dueRequests = r.u64(), dueAmount = r.u128()
  const delayedApprovals = r.u64(), invalidApprovals = r.u64(), withdrawalReserve = r.u64()
  const failedRequests = r.u64(), failedAmount = r.u128()
  const withdrawalsFunded = r.bool() ? r.bool() : null
  const nextPayment = r.optionU64(), nextFailure = r.optionU64()
  const plannedOperations = r.optionU64(), reservedRebate = r.u64(), workCursor = r.u64()
  const planNext = r.optionKey(), planActive = r.u32(), planFunded = r.u32()
  const votedClose = r.bool(), plannedClose = r.bool()
  const stagedLength = r.u32()
  if (stagedLength !== 0 && stagedLength !== 825 && stagedLength !== 905) throw new Error('Invalid staged pool size')
  const stagedPool = bytes.subarray(r.take(stagedLength), r.offset)
  const paidRequests = r.u64(), paidAmount = r.u64(), committedAutomations = r.u64()
  const executionTransition = r.u64(), budgetExpected = r.u64(), outstandingAmount = r.u64(), outstandingRequests = r.u64()
  return { active, phase, governanceVoters, closureVoters, locked, scanBound, retainedCount, blockedCount,
    readyCount, endingCycle, cutoff, fundedMembers, upperBound, spendable, timelockSeconds, executionDelay,
    nextUnindexed, unresolvedCount, lastCompletedCycle, lastRebatePaid, rebateRate, rebateCap,
    pendingOperations, lastCompletedOperations, scanCursor, dueRequests, dueAmount, delayedApprovals,
    invalidApprovals, withdrawalReserve, failedRequests, failedAmount, withdrawalsFunded,
    nextPayment, nextFailure, plannedOperations, reservedRebate, workCursor,
    planNext, planActive, planFunded, votedClose, plannedClose, stagedPool, paidRequests, paidAmount,
    committedAutomations, executionTransition, budgetExpected, outstandingAmount, outstandingRequests }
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

// Mirrors Member::select. Exited members can retain older published images.
// The final 20 bytes hold closure choice and staging metadata.
export function selectMemberImage(bytes: Uint8Array, cycle: bigint): Uint8Array {
  if (typeof cycle !== 'bigint' || cycle < 0n || cycle >= (1n << 64n)) {
    throw new Error('Expected a committed pool cycle in the u64 range')
  }
  const image = 317
  if (bytes.length !== image * 2 + 8 + 20) throw new Error('Truncated or unsupported Member account')
  const base = new AccountReader(bytes, 'Member')
  const version = base.view.getBigUint64(image, true)
  if (version === 0n || version > cycle) return bytes.subarray(0, image)
  const published = bytes.subarray(image + 8, image * 2 + 8)
  new AccountReader(published, 'Member')
  // Pool and wallet immediately follow the discriminator. Bump follows aliasVersion.
  if (!bytes.subarray(8, 72).every((v, i) => published[8 + i] === v) || bytes[150] !== published[150]) {
    throw new Error('Member image identity mismatch')
  }
  return published
}

const dispositions = ['Pending', 'Executed', 'Superseded', 'Deferred', 'Failed'] as const
const reasons = ['None', 'WindowElapsed', 'StaleAuthority', 'Unavailable', 'Shortfall', 'InvalidChange'] as const

function readTally(r: AccountReader): { tally?: { available: number; completed: number; nextMember: string | null; turnoutBps: number } } {
  if (r.bytes.length !== 359) return {}
  const available = Number(r.u64()), completed = r.u16(), nextMember = r.optionKey(), turnoutBps = r.u16()
  if (available > 0xffffffff || completed > 366 || !turnoutBps || turnoutBps > 10000) throw new Error('Invalid proposal tally')
  return { tally: { available, completed, nextMember, turnoutBps } }
}

export function readProposalTerms(r: AccountReader) {
  return {
    group: r.enum(['Independent', 'Budget', 'Closure'] as const),
    policy: {
      blocking: r.bool(),
      deferCycles: r.bool() ? r.u16() : null,
      reproposeAfter: r.bool() ? r.u16() : null,
    },
    baseCycle: r.u64(), targetVersion: r.u64(), configMask: r.u16(),
    runtime: {
      firstEligible: r.optionU64(), transition: r.u64(), expiry: r.i64(),
      disposition: r.enum(dispositions), reason: r.enum(reasons),
      successorDue: r.optionU64(), predecessor: r.optionU64(), successor: r.optionU64(),
    },
    ...readTally(r),
  }
}

function scopedReader(bytes: Uint8Array, name: 'Control' | 'Budget' | 'ClosureBallot' | 'ClosureVote' |
  'ExecutionReceipt' | 'Liability', pool: string) {
  const r = new AccountReader(bytes, name)
  const schema = r.u8(), bump = r.u8()
  if (schema !== 1) throw new Error(`Unsupported ${name} schema`)
  if (r.key() !== pool) throw new Error(`${name} belongs to another pool`)
  return { r, header: { schema, bump, pool } }
}

export function decodeControl(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'Control', pool)
  return { ...header,
    owner: r.enum(['Open', 'Rollover', 'Closure'] as const), phase: r.enum(rolloverPhases),
    transition: r.u64(), endingCycle: r.u64(), boundary: r.i64(), cutoff: r.i64(),
    inventoryBound: r.u64(), scanCursor: r.u64(), workCursor: r.u64(), memberCursor: r.u64(),
    closureCursor: r.u64(), rosterVersion: r.u64(), stagedVersion: r.u64(), ballotSequence: r.u64(),
    queuedBoundary: r.u64(), recoveryAt: r.i64(), operations: r.u64(), liabilityTail: r.u64(),
    liabilityCursor: r.u64(), configVersion: r.u64(), stagedConfigVersion: r.u64(),
    quorumFlags: r.u64(), funded: r.u64(), contributors: r.u64(), noticeEnd: r.i64(),
    rebateRate: r.u64(), cash: r.u128(), escrow: r.u128(), surplus: r.u128(), outstanding: r.u128(),
    benefits: r.u128(), rebateReserve: r.u128(), batch: r.u64(),
    auditedTransition: r.u64(), requestCursor: r.u64(), rangeAmount: r.u128(), rangePaid: r.u64(),
    auditedOutstanding: r.u64(), auditedRebates: r.u64(), unmatchedReceipts: r.u64(), journalVerified: r.bool(),
  }
}

export function decodeBudget(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'Budget', pool)
  return { ...header,
    transition: r.u64(), cycle: r.u64(), expected: r.u64(), scanned: r.u64(), distinct: r.u64(),
    first: r.u64(), end: r.u64(), requested: r.u128(), reserved: r.u64(), paid: r.u64(),
    charges: r.u128(),
    decision: r.enum(['Staging', 'Accepted', 'Shortfall', 'Conflict', 'Deferred', 'Unavailable'] as const),
    mask: r.u16(), invalid: r.bool(), unavailable: r.bool(), canDefer: r.bool(), resolved: r.u64(),
  }
}

export function decodeClosureBallot(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'ClosureBallot', pool)
  return { ...header,
    sequence: r.u64(), rosterVersion: r.u64(), denominator: r.u64(), yes: r.u64(), no: r.u64(),
    deadline: r.i64(), noticeSeconds: r.i64(), thresholdBps: r.u16(),
    result: r.enum(['Voting', 'Lost', 'Won'] as const), fallback: r.bool(), openedAt: r.i64(), ...readNomination(r),
  }
}

function readNomination(r: AccountReader): { nominator?: string; votingCycles?: bigint } {
  const nominator = r.key(), votingCycles = r.u64()
  return votingCycles ? { nominator, votingCycles } : {}
}

function readRevision(r: AccountReader): { revision?: bigint } {
  const revision = r.u64()
  return revision ? { revision } : {}
}

export function decodeClosureVote(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'ClosureVote', pool)
  return { ...header,
    sequence: r.u64(), wallet: r.key(), approve: r.bool(),
    ...readRevision(r),
  }
}

export function decodeExecutionReceipt(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'ExecutionReceipt', pool)
  return { ...header,
    transition: r.u64(), proposal: r.u64(), cycle: r.u64(), expiry: r.i64(), operations: r.u64(),
    successorDue: r.u64(), target: r.key(), disposition: r.enum(dispositions),
    reason: r.enum(reasons), ticket: r.u64(),
  }
}

export function decodeLiability(bytes: Uint8Array, pool: string) {
  const { r, header } = scopedReader(bytes, 'Liability', pool)
  return { ...header,
    index: r.u64(), transition: r.u64(), amount: r.u64(), charge: r.u64(), request: r.key(),
    beneficiary: r.key(), destination: r.key(), mint: r.key(), paid: r.bool(),
  }
}

export function decodeRebate(bytes: Uint8Array, pool: string) {
  const r = new AccountReader(bytes, 'Rebate')
  if (r.key() !== pool) throw new Error('Rebate belongs to another pool')
  return { pool,
    transition: r.u64(), cycle: r.u64(), cranker: r.key(), mint: r.key(), amount: r.u64(),
    paid: r.bool(),
  }
}

type Located<T> = T & { address: string }
type Budget = Located<ReturnType<typeof decodeBudget>>
type Liability = Located<ReturnType<typeof decodeLiability>>
export interface OperatorState {
  control: Located<ReturnType<typeof decodeControl>> | null
  ballot: Located<ReturnType<typeof decodeClosureBallot>> | null
  votes: Located<ReturnType<typeof decodeClosureVote>>[]
  budget: Budget | null
  budgets: Budget[]
  liabilities: Liability[]
  stagedLiabilities: Liability[]
  rebates: Located<ReturnType<typeof decodeRebate>>[]
  executions: Located<ReturnType<typeof decodeExecutionReceipt>>[]
}

function indexSeed(n: bigint) {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, n, true)
  return bytes
}

// Read the versioned records together. Rebates predate the version header
// and use offset 8. Neither a staged request nor a failed budget is payable.
export async function fetchOperatorState(
  connection: Connection, program: PublicKey, pool: string, minContextSlot?: number,
): Promise<OperatorState> {
  const config = { commitment: 'confirmed' as const, minContextSlot }
  const [records, payouts] = await Promise.all([
    connection.getProgramAccounts(program, { ...config, filters: [{ memcmp: { offset: 10, bytes: pool } }] }),
    connection.getProgramAccounts(program, { ...config, filters: [
      { dataSize: ACCOUNT_SIZES.Rebate! }, { memcmp: { offset: 8, bytes: pool } },
    ] }),
  ])
  function read<T extends object>(
    name: keyof typeof DISCRIMINATORS, decode: (bytes: Uint8Array, pool: string) => T,
    seed: string, suffix: (record: T) => Uint8Array[],
  ): Located<T>[] {
    return (name === 'Rebate' ? payouts : records).flatMap(({ account, pubkey }) => {
      if (!DISCRIMINATORS[name].every((v, i) => account.data[i] === v)) return []
      const record = decode(account.data, pool)
      const [key, bump] = PublicKey.findProgramAddressSync([
        new TextEncoder().encode(seed), new PublicKey(pool).toBytes(), ...suffix(record),
      ], program)
      if (!account.owner.equals(program) || !pubkey.equals(key) || ('bump' in record && record.bump !== bump)) {
        throw new Error(`Invalid ${name} account`)
      }
      return [{ ...record, address: pubkey.toBase58() }]
    })
  }
  const control = read('Control', decodeControl, 'control', () => [])[0] ?? null
  const ballots = read('ClosureBallot', decodeClosureBallot, 'ballot', b => [indexSeed(b.sequence)])
  const ballot = ballots.find(b => b.sequence === control?.ballotSequence) ?? null
  const votes = read('ClosureVote', decodeClosureVote, 'vote', v => [indexSeed(v.sequence), new PublicKey(v.wallet).toBytes()])
    .filter(v => v.sequence === ballot?.sequence)
  const budgets = read('Budget', decodeBudget, 'budget', b => [indexSeed(b.transition)])
  const budget = budgets.find(b => b.transition === control?.transition) ?? null
  const executions = read('ExecutionReceipt', decodeExecutionReceipt, 'receipt', e => [indexSeed(e.transition), indexSeed(e.proposal)])
  const rebates = read('Rebate', decodeRebate, 'rebate', r => [indexSeed(r.transition)])
  const entries = read('Liability', decodeLiability, 'liability', l => [indexSeed(l.index)])
  const accepted = new Map(budgets.filter(b => b.decision === 'Accepted').map(b => [b.transition, b]))
  const liabilities: Liability[] = [], stagedLiabilities: Liability[] = []
  const totals = new Map<bigint, { paid: bigint; reserved: bigint; count: bigint }>()
  for (const l of entries) {
    const b = accepted.get(l.transition)
    if (!b) {
      if (l.paid) throw new Error('Paid liability without an accepted budget')
      if (budget?.transition === l.transition && budget.decision === 'Staging') stagedLiabilities.push(l)
      continue
    }
    if (l.index < b.first || l.index >= b.end || !l.amount) throw new Error('Invalid accepted liability range')
    const tally = totals.get(l.transition) ?? { paid: 0n, reserved: 0n, count: 0n }
    tally[l.paid ? 'paid' : 'reserved'] += l.amount
    tally.count++
    totals.set(l.transition, tally)
    liabilities.push(l)
  }
  let outstanding = 0n
  for (const b of accepted.values()) {
    const { count, paid, reserved } = totals.get(b.transition) ?? { count: 0n, paid: 0n, reserved: 0n }
    if (!control || !b.transition || b.transition > control.transition || b.end > control.liabilityTail ||
        b.scanned !== b.expected || b.end - b.first !== b.distinct || count !== b.distinct ||
        paid !== b.paid || reserved !== b.reserved || paid + reserved !== b.requested) {
      throw new Error('Inconsistent accepted budget and liabilities')
    }
    outstanding += reserved
  }
  const earned = rebates.reduce((sum, r) => sum + (r.paid ? 0n : r.amount), 0n)
  if (outstanding !== (control?.outstanding ?? 0n) || earned !== (control?.rebateReserve ?? 0n)) {
    throw new Error('Inconsistent outstanding reserves. Refresh operator state.')
  }
  return { control, ballot, votes, budget, budgets, liabilities, stagedLiabilities, rebates, executions }
}

export function effectiveWithdrawalStatus(request: Withdrawal, state: OperatorState, closed: boolean) {
  if (request.status === 'Outstanding') {
    const liability = state.liabilities.find(l => l.index === request.liabilityIndex)
    if (!liability) return closed ? 'PoolClosed' : 'Pending'
    const budget = state.budgets.find(b => b.transition === liability.transition)
    if (!budget || request.lastDueCycle !== budget.cycle || liability.paid ||
        liability.request !== request.address || liability.amount !== request.amount ||
        liability.beneficiary !== request.requester || liability.destination !== request.recipient ||
        liability.pool !== request.pool || !request.requiresProposal) {
      throw new Error('Withdrawal does not match accepted liability')
    }
  }
  if (request.failure === 'PoolClosed' || (closed && request.status === 'Pending' && request.requiresProposal)) return 'PoolClosed'
  return request.status
}

type Integer = bigint | string | { toString(): string }
type LiveTally = {
  fundedYes: number; fundedNo: number; contributorYes: number; contributorNo: number
  available: Integer; yes: Integer; no: Integer; start: Integer; deadline: Integer; duration: Integer
}

// Include elapsed intervals even if nobody has signed since the last cutoff.
export function closureVotes(t: LiveTally, roster: { funded: number; contributors: number }, now: bigint) {
  const start = BigInt(t.start.toString()), deadline = BigInt(t.deadline.toString()), duration = BigInt(t.duration.toString())
  if (duration <= 0n || start > now || start > deadline || (deadline - start) % duration !== 0n) {
    throw new Error('Invalid closure interval')
  }
  const n = ((now < deadline ? now : deadline) - start) / duration
  const denominator = BigInt(t.available.toString()) + n * BigInt(roster.funded || roster.contributors)
  const yes = BigInt(t.yes.toString()) + n * BigInt(roster.funded ? t.fundedYes : t.contributorYes)
  const no = BigInt(t.no.toString()) + n * BigInt(roster.funded ? t.fundedNo : t.contributorNo)
  if (yes < 0n || no < 0n || yes + no > denominator) throw new Error('Invalid closure totals')
  return { denominator, yes, no, objectionsRequired: denominator ? (denominator + 9n) / 10n : 1n }
}

// Mirrors Control::queue, including a winning mirror that has not yet been
// finalized. A sealed pool may retain the old queue as historical evidence.
export function closureStatus(state: OperatorState, winningDeadline: bigint, nextCycleStart: bigint, now: bigint) {
  const { control, ballot } = state
  const requiredYes = ballot && !ballot.votingCycles ? (ballot.denominator * BigInt(ballot.thresholdBps) + 9999n) / 10000n : null
  const won = winningDeadline > 0n && now >= winningDeadline
  let queuedBoundary = 0n, recoveryAt = 0n
  if (control && control.owner !== 'Closure') {
    queuedBoundary = control.queuedBoundary
    recoveryAt = control.recoveryAt
    if (won && !queuedBoundary) {
      if (control.owner === 'Rollover') queuedBoundary = control.transition
      else if (nextCycleStart <= winningDeadline) queuedBoundary = control.transition + 1n
      if (queuedBoundary) recoveryAt = winningDeadline + 14400n
    }
  }
  return { won, queuedBoundary, recoveryAt, recoveryDue: queuedBoundary > 0n && recoveryAt > 0n && now >= recoveryAt, requiredYes }
}

// The 57-byte claim tally precedes the final 96 bytes of pool history.
export function readRefundPhase(bytes: Uint8Array) {
  if (bytes.length !== 905 && bytes.length !== 825) throw new Error('Unsupported pool account size')
  const phase = bytes[bytes.length - 96 - 57]
  if (phase > 2) throw new Error('Invalid closure tally state')
  return (['Pending', 'Counting', 'Ready'] as const)[phase]
}

export function readPublishedMember(address: string, bytes: Uint8Array, committedCycle: bigint) {
  new PublicKey(address)
  const r = new AccountReader(selectMemberImage(bytes, committedCycle), 'Member')
  const pool = r.key(), wallet = r.key(), role = r.enum(['Member', 'Spender', 'Admin']), isFunded = r.bool(), depositedTotal = r.u64()
  r.take(32 + 32 + 4 + 1)
  const surplusAmount = r.u64()
  const totalWithdrawn = r.u64()
  const closureClaimed = r.bool()
  const lastBenefitIndex = r.u128()
  const cumulativeBenefitReceived = r.u64()
  const totalContributions = r.u64(), surplusCycle = r.u64()
  const fundedCycle = r.u64(), isPaused = r.bool(), nextMember = r.optionKey(), status = r.enum(['Active', 'Leaving', 'Exited', 'Evicted'])
  const claimableSurplusEscrow = r.u64()
  const vouchedBy = r.optionKey()
  const lineageDepth = r.u32()
  const vouchedCount = r.u32()
  const joinedCycle = r.u64()
  const fundedCycleStreak = r.u64(), isMaturedVoter = r.bool()
  return {
    address, pool, wallet, role, isFunded, depositedTotal, totalContributions, surplusCycle, fundedCycle, isPaused, nextMember, status, fundedCycleStreak, isMaturedVoter,
    surplusAmount, totalWithdrawn, lastBenefitIndex, cumulativeBenefitReceived, closureClaimed, claimableSurplusEscrow, vouchedBy, lineageDepth, vouchedCount, joinedCycle,
  }
}

// Mirror settle_closure_benefit on the published member image, without
// spending principal or treating a pending withdrawal as a refund.
export function closureWallet(member: ReturnType<typeof readPublishedMember> | undefined, pool: {
  currentCycle: Integer; memberObligationAmount: Integer; cumulativeBenefitPerMember: Integer
  electorate: { funded: number; version: Integer }; isClosing: boolean
}, ballot: OperatorState['ballot'], now: bigint, won: boolean) {
  const cycle = BigInt(pool.currentCycle.toString())
  if (now < 0n || cycle < 0n) throw new Error('Invalid closure clock')
  let unrealized = 0n
  if (member) {
    const m = member
    if (m.surplusAmount > m.totalContributions) throw new Error('Surplus exceeds contributions')
    const funded = m.isFunded && (cycle > m.surplusCycle ? m.fundedCycle === m.surplusCycle
      : m.fundedCycle === cycle && m.depositedTotal >= BigInt(pool.memberObligationAmount.toString()))
    const delta = BigInt(pool.cumulativeBenefitPerMember.toString()) - m.lastBenefitIndex
    const benefit = m.cumulativeBenefitReceived + (funded && delta > 0n ? delta / 1_000_000_000_000n : 0n)
    if (!m.closureClaimed && benefit >= 1n << 64n) throw new Error('Closure benefit overflow')
    const junior = m.totalContributions - m.surplusAmount - benefit
    unrealized = m.claimableSurplusEscrow + (m.closureClaimed ? 0n : m.surplusAmount + (junior > 0n ? junior : 0n))
  }
  const active = member?.status === 'Active' && (pool.electorate.funded ? member.isFunded : member.totalContributions > 0n)
  const open = !pool.isClosing && !won && BigInt(pool.electorate.version.toString()) > 0n
  const live = ballot?.result === 'Voting' && now >= ballot.openedAt && now < ballot.deadline
  const blocked = ballot?.result === 'Lost' || (ballot?.result === 'Voting' && now >= ballot.deadline && !won && !pool.isClosing)
  const repeat = !!member && ballot?.nominator === member.wallet
  const canNominateNext = open && unrealized > 0n && !repeat
  return {
    unrealized, canNominateNext, canNominate: canNominateNext && (!ballot || blocked),
    canObject: open && live && active, repeat, blocked,
    refundClaimed: member?.closureClaimed ?? false, escrowOutstanding: member?.claimableSurplusEscrow ?? 0n,
  }
}
