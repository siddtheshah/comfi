import { readRefundPhase, closureVotes, closureStatus, fetchOperatorState, effectiveWithdrawalStatus, type OperatorState, AccountReader, readProposalTerms, readPublishedMember, closureWallet, DISCRIMINATORS, decodeWithdrawal, readProgress, fetchOutcomes, failureReasons, type RolloverProgress, type Withdrawal, type WithdrawalOutcome } from './rollover.js'
import { Connection, PublicKey } from '@solana/web3.js'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const POOL_DISCRIMINATOR_BS58 = 'hQrXeCntzbV' // sha256("account:Pool")[..8]

const PROPOSAL_KINDS = [
  'SetSpenderLimit',
  'ApproveWithdrawal',
  'ConfigurationModification',
  'ClosePool',
  'EvictMember',
  'AdmitMember',
  'InstallAutomation',
  'ConfigureAutomation',
  'InvokeAutomation',
  'UninstallAutomation',
] as const

export type ExecutionMode = 'on_deadline' | 'threshold_met'
export type ProposalKind = (typeof PROPOSAL_KINDS)[number]
export type ProposalState = 'Queued' | 'Open' | 'Executable' | 'Executed' | 'Rejected' | 'FundingFailed' | 'PaymentFailed' | 'Superseded' | 'Failed'

export interface ComfiClientConfig {
  rpcUrl: string
  programId: string
  appUrl: string
}

export interface DecodedPoolMetrics {
  isClosing: boolean
  totalNonConferredCapital: string
  cumulativeBenefitPerMember: string
  totalSettledCapital: string
  fundedMemberCount: number
  totalConferredCapital: string
  isLocked: boolean
  minQuorumMembers: number
  minQuorumBps: number
  lockedConsecutiveCycles: string
  autoCloseCyclesThreshold: string
  totalEscrowedSurplus: string
  admissionMode: 'InviteVouched' | 'Open'
  votingMaturationCycles: string
  proposalExecutionDelayCycles: string
  votingMemberCount: number
  rebateRateAtomic: string
  rebateCapAtomic: string
  pendingRebateRateAtomic: string
  pendingRebateCapAtomic: string
  scanningWithdrawals: boolean
  withdrawalReserveAtomic: string
  pendingApprovals: string
  rolloverCursor: string | null
  electorate: { version: string; funded: number; contributors: number }
  ballot: { sequence: string; rosterVersion: string; winningDeadline: string; noticeSeconds: string }
  closureTiming: { duration: string; notice: string }
  refundPhase?: ReturnType<typeof readRefundPhase>
  closureTally?: {
    fundedYes: number; fundedNo: number; contributorYes: number; contributorNo: number
    available: string; yes: string; no: string; start: string; deadline: string; duration: string
  }
}

export interface DecodedPoolSummary {
  address: string
  id: number
  creator: string
  vault: string
  vaultBalanceUsdc: string
  vaultBalanceAtomic: string
  memberCap: number
  memberCount: number
  minimumDepositUsdc: string
  memberObligationUsdc: string
  voteThresholdBps: number
  currentCycle: string
  cycleDurationSeconds: string
  cycleStartedAt: string
  isCycleOverdue: boolean
  quorumHealth: {
    participationBps: number
    satisfied: boolean
  } | null
  metrics: DecodedPoolMetrics | null
}

export interface DecodedProposal {
  address: string
  pool: string
  id: string
  proposer: string
  kind: ProposalKind
  actionDetails: Record<string, string | number>
  yesVotes: number
  noVotes: number
  votingCycle: string
  deadlineCycle: string
  executableCycle: string
  deadline: string
  executableAfter: string
  state: ProposalState
  executionMode: ExecutionMode
  voteThresholdBps: number
  effectiveVoteThresholdBps: number
  targetIsVoter: boolean
  terms: Omit<ReturnType<typeof readProposalTerms>, 'runtime' | 'baseCycle' | 'targetVersion'> & {
    baseCycle: string
    targetVersion: string
    runtime: JsonFields<ReturnType<typeof readProposalTerms>['runtime']>
  }
}

export interface DecodedMember {
  closure?: JsonFields<ReturnType<typeof closureWallet>>
  address: string
  pool: string
  wallet: string
  role: string
  isFunded: boolean
  depositedTotalUsdc: string
  totalContributionsUsdc: string
  fundedCycle: string
  isPaused: boolean
  status: string
  fundedCycleStreak: string
  isMaturedVoter: boolean
  surplusAmountUsdc: string
  totalWithdrawnUsdc: string
  closureClaimed: boolean
  claimableSurplusEscrowUsdc: string
  vouchedBy: string | null
  lineageDepth: number
  vouchedCount: number
  joinedCycle: string
}

export const SUPPORTED_ACTION_TYPES = [
  'vote',
  'finalize_proposal',
  'execute_proposal',
  'roll_cycle',
  'open_closure_ballot', 'vote_closure', 'finalize_closure_ballot', 'recover_closure',
  'settle_withdrawal', 'collect_rebate',
  'claim_closure_refund',
  'claim_eviction_refund',
  'leave_pool',
] as const

export type ComfiActionType = (typeof SUPPORTED_ACTION_TYPES)[number]

export interface PrepareActionLinkInput {
  action: ComfiActionType
  poolAddress: string
  proposalId?: number
  voteChoice?: 'yes' | 'no'
  index?: string
  sequence?: string
  transition?: string
  walletAddress?: string
}

export interface PreparedActionLink {
  action: ComfiActionType
  poolAddress: string
  url: string
  requiresWalletSignature: boolean
  summary: string
}

export function toBase58(buffer: Uint8Array): string {
  if (!buffer || buffer.length === 0) {
    throw new Error('Invalid buffer provided to toBase58: expected non-empty Uint8Array.')
  }
  const digits = [0]
  for (let i = 0; i < buffer.length; i++) {
    for (let j = 0; j < digits.length; j++) {
      digits[j] <<= 8
    }
    digits[0] += buffer[i]
    let carry = 0
    for (let j = 0; j < digits.length; ++j) {
      digits[j] += carry
      carry = (digits[j] / 58) | 0
      digits[j] %= 58
    }
    while (carry) {
      digits.push(carry % 58)
      carry = (carry / 58) | 0
    }
  }
  for (let i = 0; buffer[i] === 0 && i < buffer.length - 1; i++) {
    digits.push(0)
  }
  return digits.reverse().map(d => BASE58_ALPHABET[d]).join('')
}

export function formatUsdc(atomic: bigint): string {
  const negative = atomic < 0n
  const abs = negative ? -atomic : atomic
  const whole = abs / 1_000_000n
  const frac = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  const formatted = frac ? `${whole}.${frac}` : `${whole}.00`
  return `${negative ? '-' : ''}$${formatted} USDC`
}

export function assertValidUrl(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing required ${label}.`)
  }
  const parsed = new URL(value.trim())
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label} protocol '${parsed.protocol}': expected http or https.`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function assertValidPublicKey(value: string, label: string): PublicKey {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing required ${label}.`)
  }
  return new PublicKey(value.trim())
}

export function validateClientConfig(config: ComfiClientConfig): ComfiClientConfig {
  return {
    rpcUrl: assertValidUrl(config.rpcUrl, 'rpcUrl'),
    programId: assertValidPublicKey(config.programId, 'programId').toBase58(),
    appUrl: assertValidUrl(config.appUrl, 'appUrl'),
  }
}

export function prepareActionLink(
  appUrl: string, input: PrepareActionLinkInput,
  proposal?: Pick<DecodedProposal, 'pool' | 'id' | 'kind' | 'state'> & Partial<Pick<DecodedProposal, 'terms'>>,
): PreparedActionLink {
  const base = assertValidUrl(appUrl, 'appUrl')
  if (!SUPPORTED_ACTION_TYPES.includes(input.action)) {
    throw new Error(`Unsupported action '${String(input.action)}'. Expected one of: ${SUPPORTED_ACTION_TYPES.join(', ')}.`)
  }
  const poolKey = assertValidPublicKey(input.poolAddress, 'poolAddress').toBase58()
  const params = new URLSearchParams({
    comfiAction: input.action,
    pool: poolKey,
  })

  if (input.action === 'vote' || input.action === 'finalize_proposal' || input.action === 'execute_proposal') {
    if (typeof input.proposalId !== 'number' || !Number.isSafeInteger(input.proposalId) || input.proposalId < 0) {
      throw new Error(`Action '${input.action}' requires a non-negative integer proposalId.`)
    }
    params.set('proposalId', String(input.proposalId))
  }

  if (input.action === 'execute_proposal') {
    if (!proposal || proposal.id !== String(input.proposalId) || proposal.pool !== poolKey) {
      throw new Error('Load the matching on-chain proposal before preparing an execution link.')
    }
    if (proposal.kind === 'ApproveWithdrawal') throw new Error('Withdrawal budgets are accepted only at rollover. Review settle_withdrawal for an accepted liability.')
    if (proposal.kind === 'SetSpenderLimit' || proposal.terms?.group === 'Budget') {
      throw new Error('Budget proposals require collective rollover.')
    }
    if (proposal.state !== 'Executable') throw new Error('Proposal is no longer executable.')
  }

  const field = input.action === 'settle_withdrawal' ? 'index' : input.action === 'collect_rebate' || input.action === 'recover_closure' ? 'transition'
    : input.action === 'vote_closure' || input.action === 'finalize_closure_ballot' || input.action === 'open_closure_ballot' ? 'sequence' : null
  if (field) {
    const value = input[field]
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
      throw new Error(`Expected a decimal u64 ${field}.`)
    }
    params.set(field, value)
  }
  if (input.action === 'vote' || input.action === 'vote_closure') {
    if (input.voteChoice !== 'yes' && input.voteChoice !== 'no') {
      throw new Error(`Action '${input.action}' requires voteChoice to be 'yes' or 'no'.`)
    }
    params.set('choice', input.voteChoice)
  }

  if (input.walletAddress !== undefined) {
    params.set('wallet', assertValidPublicKey(input.walletAddress, 'walletAddress').toBase58())
  }

  const url = `${base}/?${params.toString()}`
  const summary =
    input.action === 'roll_cycle'
      ? `Review rollover progress for pool ${poolKey}. A cranker submits each batch separately.`
      : input.action === 'vote'
      ? `Open ComFi to sign a ${input.voteChoice!.toUpperCase()} vote on proposal #${input.proposalId} in pool ${poolKey}.`
      : input.action === 'execute_proposal' || input.action === 'finalize_proposal'
        ? `Open ComFi to sign ${input.action} for proposal #${input.proposalId} in pool ${poolKey}.`
        : `Open ComFi to review ${input.action} in pool ${poolKey}.`

  return {
    action: input.action,
    poolAddress: poolKey,
    url,
    requiresWalletSignature: input.action !== 'roll_cycle',
    summary,
  }
}

function decodePoolMetrics(bytes: Uint8Array): DecodedPoolMetrics | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 273
  const take = (size: number) => {
    if (offset + size > bytes.length) throw new Error(`Truncated pool metrics at byte ${offset}`)
    const start = offset
    offset += size
    return start
  }
  const u8 = () => view.getUint8(take(1))
  const u32 = () => view.getUint32(take(4), true)
  const u64 = () => view.getBigUint64(take(8), true)
  const i64 = () => view.getBigInt64(take(8), true)
  const u128 = () => {
    const low = u64()
    return low + (u64() << 64n)
  }
  const tag = () => {
    const value = u8()
    if (value > 1) throw new Error('Invalid pool boolean or option tag')
    return value
  }
  const bool = () => tag() === 1
  const mode = (): ExecutionMode => (tag() === 1 ? 'threshold_met' : 'on_deadline')
  const admission = (): 'InviteVouched' | 'Open' => (tag() === 1 ? 'Open' : 'InviteVouched')
  const option = <T>(read: () => T): T | null => (tag() === 1 ? read() : null)
  const pubkey = () => toBase58(bytes.subarray(take(32), offset))

  const isClosing = bool()
  const totalNonConferredCapital = u64()
  u64() // closeDeadlineCycles
  mode() // closeExecutionMode
  const totalSettledCapital = u64()
  const fundedMemberCount = u32()
  const cumulativeBenefitPerMember = u128()
  const totalConferredCapital = u64()
  bool() // hasSnapshottedClosure
  u64() // closingVaultBasis
  u64() // closingNonConferredBasis
  u64() // closingConferredPoolCapital
  option(pubkey) // headMember
  const rolloverCursor = option(pubkey)
  option(pubkey) // rolloverPrevMember
  const isLocked = bool()
  const minQuorumMembers = u32()
  const minQuorumBps = u32()
  const lockedConsecutiveCycles = u64()
  const autoCloseCyclesThreshold = u64()
  u32() // pendingMinQuorumMembers
  u32() // pendingMinQuorumBps
  u64() // pendingAutoCloseCyclesThreshold
  const totalEscrowedSurplus = u64()
  u64() // evictionDeadlineCycles
  mode() // evictionExecutionMode
  u64() // pendingEvictionDeadlineCycles
  mode() // pendingEvictionExecutionMode
  const admissionMode = admission()
  const votingMaturationCycles = u64()
  const proposalExecutionDelayCycles = u64()
  const votingMemberCount = u32()
  option(admission)
  option(u64)
  option(u64)

  return {
    isClosing,
    totalNonConferredCapital: totalNonConferredCapital.toString(),
    cumulativeBenefitPerMember: cumulativeBenefitPerMember.toString(),
    totalSettledCapital: totalSettledCapital.toString(),
    fundedMemberCount,
    totalConferredCapital: totalConferredCapital.toString(),
    isLocked,
    minQuorumMembers,
    minQuorumBps,
    lockedConsecutiveCycles: lockedConsecutiveCycles.toString(),
    autoCloseCyclesThreshold: autoCloseCyclesThreshold.toString(),
    totalEscrowedSurplus: totalEscrowedSurplus.toString(),
    admissionMode,
    votingMaturationCycles: votingMaturationCycles.toString(),
    proposalExecutionDelayCycles: proposalExecutionDelayCycles.toString(),
    votingMemberCount,
    rebateRateAtomic: u64().toString(),
    rebateCapAtomic: u64().toString(),
    pendingRebateRateAtomic: u64().toString(),
    pendingRebateCapAtomic: u64().toString(),
    scanningWithdrawals: bool(),
    withdrawalReserveAtomic: u64().toString(),
    pendingApprovals: u64().toString(),
    rolloverCursor,
    electorate: { version: u64().toString(), funded: u32(), contributors: u32() },
    ballot: {
      sequence: u64().toString(), rosterVersion: u64().toString(),
      winningDeadline: i64().toString(), noticeSeconds: i64().toString(),
    },
    closureTiming: { duration: i64().toString(), notice: i64().toString() },
    ...(bytes.length === 905 && { refundPhase: readRefundPhase(bytes), closureTally: (() => {
      const fundedYes = u32(), fundedNo = u32(), contributorYes = u32(), contributorNo = u32()
      take(16)
      return { fundedYes, fundedNo, contributorYes, contributorNo, available: u64().toString(), yes: u64().toString(),
        no: u64().toString(), start: i64().toString(), deadline: i64().toString(), duration: i64().toString() }
    })() }),
  }
}

export function decodePoolSummary(
  address: string,
  dataBytes: Uint8Array,
  vaultBalanceAtomic: bigint,
  nowSeconds = Math.floor(Date.now() / 1000)
): DecodedPoolSummary {
  if (![825, 905].includes(dataBytes.length)) {
    throw new Error(`Invalid pool account data length: ${dataBytes.length} bytes (expected 825 or 905).`)
  }
  assertValidPublicKey(address, 'poolAddress')
  if (toBase58(dataBytes.subarray(0, 8)) !== POOL_DISCRIMINATOR_BS58) {
    throw new Error('Invalid Pool account discriminator.')
  }

  const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength)
  const idBig = view.getBigUint64(40, true)
  const creator = toBase58(dataBytes.subarray(48, 80))
  const vault = toBase58(dataBytes.subarray(80, 112))
  const memberCap = view.getUint32(112, true)
  const memberCount = view.getUint32(116, true)
  const minimumDepositAtomic = view.getBigUint64(120, true)
  const memberObligationAtomic = view.getBigUint64(128, true)
  const voteThresholdBps = view.getUint32(136, true)
  const currentCycle = view.getBigUint64(156, true)
  const cycleDurationSeconds = view.getBigInt64(164, true)
  const cycleStartedAt = view.getBigInt64(172, true)
  const metrics = decodePoolMetrics(dataBytes)

  let quorumHealth: { participationBps: number; satisfied: boolean } | null = null
  if (metrics) {
    const participationBps = memberCount > 0 ? Math.floor((metrics.fundedMemberCount * 10_000) / memberCount) : 0
    const satisfied = metrics.fundedMemberCount >= metrics.minQuorumMembers && participationBps >= metrics.minQuorumBps
    quorumHealth = { participationBps, satisfied }
  }

  const isCycleOverdue =
    cycleDurationSeconds > 0n && BigInt(nowSeconds) >= cycleStartedAt + cycleDurationSeconds

  return {
    address,
    id: Number(idBig),
    creator,
    vault,
    vaultBalanceUsdc: formatUsdc(vaultBalanceAtomic),
    vaultBalanceAtomic: vaultBalanceAtomic.toString(),
    memberCap,
    memberCount,
    minimumDepositUsdc: formatUsdc(minimumDepositAtomic),
    memberObligationUsdc: formatUsdc(memberObligationAtomic),
    voteThresholdBps,
    currentCycle: currentCycle.toString(),
    cycleDurationSeconds: cycleDurationSeconds.toString(),
    cycleStartedAt: cycleStartedAt.toString(),
    isCycleOverdue,
    quorumHealth,
    metrics,
  }
}

export function decodeProposal(address: string, bytes: Uint8Array): DecodedProposal {
  assertValidPublicKey(address, 'proposalAddress')
  const r = new AccountReader(bytes, 'Proposal')
  const pool = r.key()
  const id = r.u64()
  const proposer = r.key()
  const kind = r.enum(PROPOSAL_KINDS)
  const actionDetails: Record<string, string | number> = {}
  switch (kind) {
    case 'SetSpenderLimit':
      actionDetails.member = r.key()
      actionDetails.capUsdc = formatUsdc(r.u64())
      break
    case 'ApproveWithdrawal':
      actionDetails.request = r.key()
      break
    case 'EvictMember':
      actionDetails.member = r.key()
      break
    case 'InstallAutomation':
    case 'ConfigureAutomation':
    case 'InvokeAutomation':
      actionDetails.installation = r.key()
      actionDetails.specHashHex = r.hex32()
      break
    case 'UninstallAutomation':
      actionDetails.installation = r.key()
      break
    case 'AdmitMember':
      actionDetails.candidateWallet = r.key()
      actionDetails.vouchedBy = r.key()
      break
    case 'ClosePool':
      break
    case 'ConfigurationModification':
      actionDetails.voteThresholdBps = r.u32()
      actionDetails.cycleDurationSeconds = r.i64().toString()
      actionDetails.memberObligationUsdc = formatUsdc(r.u64())
      actionDetails.spenderLimitDeadlineCycles = r.u64().toString()
      actionDetails.withdrawalDeadlineCycles = r.u64().toString()
      actionDetails.configModificationDeadlineCycles = r.u64().toString()
      actionDetails.spenderLimitExecutionMode = r.mode()
      actionDetails.withdrawalExecutionMode = r.mode()
      actionDetails.configModificationExecutionMode = r.mode()
      actionDetails.rebateRateUsdc = formatUsdc(r.u64())
      actionDetails.rebateCapUsdc = formatUsdc(r.u64())
      break
  }

  const yesVotes = r.u32()
  const noVotes = r.u32()
  const votingCycle = r.u64()
  const deadlineCycle = r.u64()
  const executableCycle = r.u64()
  const deadline = r.i64()
  const executableAfter = r.i64()
  const state = r.enum(['Queued', 'Open', 'Executable', 'Executed', 'Rejected', 'FundingFailed', 'PaymentFailed', 'Superseded', 'Failed'] as const)
  r.u8() // bump
  const executionMode = r.mode()
  const voteThresholdBps = r.u32()
  const targetIsVoter = r.bool()
  const binding = r.optionKey()
  const terms = readProposalTerms(r)
  if (binding && kind === 'SetSpenderLimit') actionDetails.limitInstallation = binding
  if (binding && kind === 'UninstallAutomation') actionDetails.originatingProposal = binding
  if (kind === 'ApproveWithdrawal') actionDetails.settlement = 'Budget acceptance at rollover, then permissionless settle_withdrawal'

  return {
    address,
    pool,
    id: id.toString(),
    proposer,
    kind,
    actionDetails,
    yesVotes,
    noVotes,
    votingCycle: votingCycle.toString(),
    deadlineCycle: deadlineCycle.toString(),
    executableCycle: executableCycle.toString(),
    deadline: deadline.toString(),
    executableAfter: executableAfter.toString(),
    state,
    executionMode,
    voteThresholdBps,
    effectiveVoteThresholdBps: Math.max(voteThresholdBps,
      ['SetSpenderLimit', 'ConfigurationModification', 'EvictMember', 'InstallAutomation'].includes(kind) ? 6667 : 5001),
    targetIsVoter,
    terms: { ...jsonFields(terms), runtime: jsonFields(terms.runtime) },
  }
}

export function decodeMember(address: string, bytes: Uint8Array, cycle: bigint): DecodedMember {
  assertValidPublicKey(address, 'memberAddress')
  return describeMember(readPublishedMember(address, bytes, cycle))
}

function describeMember(record: ReturnType<typeof readPublishedMember>): DecodedMember {
  const { address, pool, wallet, role, isFunded, depositedTotal, totalContributions, fundedCycle, isPaused, status,
    fundedCycleStreak, isMaturedVoter, surplusAmount, totalWithdrawn, closureClaimed, claimableSurplusEscrow,
    vouchedBy, lineageDepth, vouchedCount, joinedCycle } = record

  return {
    address,
    pool,
    wallet,
    role,
    isFunded,
    depositedTotalUsdc: formatUsdc(depositedTotal),
    totalContributionsUsdc: formatUsdc(totalContributions),
    fundedCycle: fundedCycle.toString(),
    isPaused,
    status,
    fundedCycleStreak: fundedCycleStreak.toString(),
    isMaturedVoter,
    surplusAmountUsdc: formatUsdc(surplusAmount),
    totalWithdrawnUsdc: formatUsdc(totalWithdrawn),
    closureClaimed,
    claimableSurplusEscrowUsdc: formatUsdc(claimableSurplusEscrow),
    vouchedBy,
    lineageDepth,
    vouchedCount,
    joinedCycle: joinedCycle.toString(),
  }
}

type JsonFields<T> = { [K in keyof T]: Exclude<T[K], null> extends bigint ? string | Extract<T[K], null> : T[K] }

function jsonFields<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, typeof v === 'bigint' ? v.toString() : v])) as JsonFields<T>
}

export function describeOperator(state: OperatorState, pool: DecodedPoolSummary, now: bigint) {
  const { control, ballot, budget } = state
  if (control && pool.metrics && control.outstanding + control.rebateReserve !== BigInt(pool.metrics.withdrawalReserveAtomic)) {
    throw new Error('Pool reserve does not match outstanding liabilities and rebates.')
  }
  const duration = BigInt(pool.cycleDurationSeconds)
  const closure = closureStatus(state, BigInt(pool.metrics?.ballot.winningDeadline ?? 0),
    BigInt(pool.cycleStartedAt) + (duration > 31622400n ? 31622400n : duration), now)
  return {
    chainTime: now.toString(), closure: jsonFields(closure),
    control: control && jsonFields(control),
    ballot: ballot && jsonFields({ ...ballot, ...(pool.metrics?.closureTally &&
      closureVotes(pool.metrics.closureTally, pool.metrics.electorate, now)) }),
    votes: state.votes.map(jsonFields), budget: budget && jsonFields(budget),
    budgets: state.budgets.map(jsonFields), liabilities: state.liabilities.map(jsonFields),
    stagedLiabilities: state.stagedLiabilities.map(jsonFields),
    rebates: state.rebates.map(jsonFields), executions: state.executions.map(jsonFields),
  }
}

export interface ComfiRpcClient {
  getConfig(): ComfiClientConfig
  getNetworkStatus(): Promise<{
    rpcUrl: string
    programId: string
    slot: number
    blockTime: number | null
    programDeployed: boolean
  }>
  listPools(): Promise<DecodedPoolSummary[]>
  getPoolGovernance(poolAddress: string): Promise<{
    pool: DecodedPoolSummary
    proposals: DecodedProposal[]
    members: DecodedMember[]
    progress?: JsonFields<Omit<RolloverProgress, 'stagedPool'>> & { stagedPool: string } | null
    operator?: ReturnType<typeof describeOperator>
    stagedPool?: DecodedPoolSummary | null
    withdrawals?: (JsonFields<Withdrawal> & { effectiveStatus: ReturnType<typeof effectiveWithdrawalStatus> })[]
    outcomes?: (JsonFields<WithdrawalOutcome> & { explanation: string })[]
  }>
  getMemberStatus(poolAddress: string, walletAddress: string): Promise<{
    poolAddress: string
    walletAddress: string
    member: DecodedMember | null
  }>
}

export function createSolanaComfiClient(rawConfig: ComfiClientConfig): ComfiRpcClient {
  const config = validateClientConfig(rawConfig)
  const connection = new Connection(config.rpcUrl, 'confirmed')
  const programKey = new PublicKey(config.programId)

  async function fetchVaultAtomic(vaultAddress: string): Promise<bigint> {
    const balance = await connection.getTokenAccountBalance(new PublicKey(vaultAddress), 'confirmed')
    return BigInt(balance.value.amount)
  }

  return {
    getConfig() {
      return { ...config }
    },

    async getNetworkStatus() {
      const [slot, programInfo] = await Promise.all([
        connection.getSlot('confirmed'),
        connection.getAccountInfo(programKey, 'confirmed'),
      ])
      const blockTime = await connection.getBlockTime(slot)
      return {
        rpcUrl: config.rpcUrl,
        programId: config.programId,
        slot,
        blockTime,
        programDeployed: Boolean(programInfo?.executable),
      }
    },

    async listPools() {
      const accounts = await connection.getProgramAccounts(programKey, {
        commitment: 'confirmed',
        filters: [{ memcmp: { offset: 0, bytes: POOL_DISCRIMINATOR_BS58 } }],
      })
      const pools = await Promise.all(
        accounts.map(async acc => {
          const data = acc.account.data
          const vault = toBase58(data.subarray(80, 112))
          const vaultAtomic = await fetchVaultAtomic(vault)
          return decodePoolSummary(acc.pubkey.toBase58(), data, vaultAtomic)
        })
      )
      return pools.sort((a, b) => a.id - b.id)
    },

    async getPoolGovernance(poolAddress: string) {
      const poolKey = assertValidPublicKey(poolAddress, 'poolAddress')
      const controlKey = PublicKey.findProgramAddressSync([Buffer.from('control'), poolKey.toBytes()], programKey)[0]
      const { context, value: [poolInfo, initialControl] } =
        await connection.getMultipleAccountsInfoAndContext([poolKey, controlKey], 'confirmed')
      if (!poolInfo || !poolInfo.owner.equals(programKey)) {
        throw new Error(`Pool account '${poolKey.toBase58()}' not found or not owned by ComFi program ${config.programId}.`)
      }
      const vault = toBase58(poolInfo.data.subarray(80, 112))
      const scoped = (name: 'WithdrawalRequest' | 'RolloverProgress' | 'Member' | 'Proposal') => connection.getProgramAccounts(programKey, {
        commitment: 'confirmed', minContextSlot: context.slot,
        filters: [
          { memcmp: { offset: 0, bytes: toBase58(Uint8Array.from(DISCRIMINATORS[name])) } },
          { memcmp: { offset: 8, bytes: poolKey.toBase58() } },
        ],
      })
      const [vaultAtomic, requestAccounts, progressAccounts, proposalAccounts, memberAccounts, state, blockTime] =
        await Promise.all([
          fetchVaultAtomic(vault), scoped('WithdrawalRequest'), scoped('RolloverProgress'), scoped('Proposal'), scoped('Member'),
          fetchOperatorState(connection, programKey, poolAddress, context.slot), connection.getBlockTime(context.slot),
        ])
      if (blockTime === null) throw new Error('Confirmed chain time unavailable')
      const pool = decodePoolSummary(poolKey.toBase58(), poolInfo.data, vaultAtomic, blockTime)
      const operator = describeOperator(state, pool, BigInt(blockTime))
      const closed = !!pool.metrics?.isClosing || state.control?.owner === 'Closure'
      const proposals = proposalAccounts
        .map(a => decodeProposal(a.pubkey.toBase58(), a.account.data))
        .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)))
      const members = memberAccounts.map(a => {
        const key = a.pubkey.toBase58(), cycle = BigInt(pool.currentCycle)
        const record = readPublishedMember(key, a.account.data, cycle)
        const member = describeMember(record)
        if (!pool.metrics?.closureTally || !state.control) return member
        const closure = closureWallet(record, {
          ...pool.metrics, currentCycle: cycle, memberObligationAmount: poolInfo.data.readBigUInt64LE(128),
        }, state.ballot, BigInt(blockTime), operator.closure.won)
        return { ...member, closure: jsonFields(closure) }
      })

      const progress = readProgress(programKey, pool.address, progressAccounts)
      const withdrawals = requestAccounts.map(a => decodeWithdrawal(a.pubkey.toBase58(), a.account.data))
      if ([...proposals, ...members, ...withdrawals].some(a => a.pool !== pool.address)) {
        throw new Error('Governance account belongs to another pool.')
      }
      const failed = proposals.flatMap(p => p.kind === 'ApproveWithdrawal' && (p.state === 'PaymentFailed' || p.state === 'FundingFailed')
        ? [{ approval: p.address, request: String(p.actionDetails.request) }] : [])
      const outcomes = await fetchOutcomes(connection, programKey, failed, context.slot)
      const [current, journal] = await connection.getMultipleAccountsInfo([poolKey, controlKey],
        { commitment: 'confirmed', minContextSlot: context.slot })
      if (Boolean(initialControl) !== Boolean(state.control) || Boolean(journal) !== Boolean(initialControl) ||
          (journal && (!journal.owner.equals(programKey) || !initialControl?.data.equals(journal.data)))) {
        throw new Error('Rollover changed during lookup. Refresh operator state.')
      }
      if (!current?.owner.equals(programKey) || !current.data.equals(poolInfo.data)) {
        throw new Error('Pool changed during governance lookup. Refresh before preparing an action.')
      }
      return {
        pool, operator, members,
        stagedPool: progress?.active && progress.stagedPool.length
          ? decodePoolSummary(pool.address, progress.stagedPool, vaultAtomic, blockTime) : null,
        proposals: proposals.map(p => {
          const unresolved = ['Open', 'Queued', 'Executable'].includes(p.state)
          const request = withdrawals.find(r => r.address === p.actionDetails.request)
          const accepted = request && state.liabilities.some(l => l.request === request.address
            && l.transition.toString() === p.terms.runtime.transition)
          return { ...p, successorActive: !closed && p.terms.runtime.successorDue !== null,
            effectiveState: unresolved && accepted ? 'Accepted' : closed && unresolved ? 'PoolClosed' : p.state }
        }),
        progress: progress && { ...jsonFields(progress), stagedPool: Buffer.from(progress.stagedPool).toString('base64') },
        withdrawals: withdrawals.map(r => ({ ...jsonFields(r), effectiveStatus: effectiveWithdrawalStatus(r, state, closed) })),
        outcomes: outcomes.map(o => ({ ...jsonFields(o), explanation: failureReasons[o.reason] })),
        paymentPolicy: 'Requesters and voters fund their own submissions. Only accepted, unpaid liabilities are payable by any wallet, including after closure. A failed transfer stays reserved. Spent confirms receipt. Crankers pay SOL fees and rent. Reserved rollover rebates are provisional. Rebate records identify earned payouts and paid status. Amounts are atomic USDC.',
      }
    },

    async getMemberStatus(poolAddress: string, walletAddress: string) {
      const pool = assertValidPublicKey(poolAddress, 'poolAddress')
      const wallet = assertValidPublicKey(walletAddress, 'walletAddress')
      const [key] = PublicKey.findProgramAddressSync([
        new TextEncoder().encode('member'), pool.toBytes(), wallet.toBytes(),
      ], programKey)
      // Read both at one slot so a rollover cannot advance the selector between reads.
      const [root, account] = await connection.getMultipleAccountsInfo([pool, key], 'confirmed')
      if (!root?.owner.equals(programKey)) throw new Error('Invalid pool account owner')
      const { currentCycle } = decodePoolSummary(pool.toBase58(), root.data, 0n)
      if (account && !account.owner.equals(programKey)) throw new Error('Invalid member account owner')
      const member = account ? decodeMember(key.toBase58(), account.data, BigInt(currentCycle)) : null
      if (member && (member.pool !== pool.toBase58() || member.wallet !== wallet.toBase58())) {
        throw new Error('Member does not match pool and wallet')
      }
      return { poolAddress: pool.toBase58(), walletAddress: wallet.toBase58(), member }
    },
  }
}
