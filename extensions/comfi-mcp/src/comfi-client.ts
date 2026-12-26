import { Connection, PublicKey } from '@solana/web3.js'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const POOL_DISCRIMINATOR_BS58 = 'hQrXeCntzbV' // sha256("account:Pool")[..8]

const DISCRIMINATORS = {
  Proposal: [26, 94, 189, 187, 116, 136, 53, 33],
  Member: [54, 19, 162, 21, 29, 166, 17, 198],
  WithdrawalRequest: [242, 88, 147, 173, 182, 62, 229, 193],
  VoteReceipt: [104, 20, 204, 252, 45, 84, 37, 195],
} as const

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
export type ProposalState = 'Queued' | 'Open' | 'Executable' | 'Executed' | 'Rejected' | 'FundingFailed' | 'PaymentFailed' | 'Superseded'

export interface ComfiClientConfig {
  rpcUrl: string
  programId: string
  appUrl: string
}

export interface DecodedPoolMetrics {
  isClosing: boolean
  totalNonConferredCapital: string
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
  targetIsVoter: boolean
}

export interface DecodedMember {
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
  walletAddress?: string
}

export interface PreparedActionLink {
  action: ComfiActionType
  poolAddress: string
  url: string
  requiresWalletSignature: true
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

export function prepareActionLink(appUrl: string, input: PrepareActionLinkInput): PreparedActionLink {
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
    if (typeof input.proposalId !== 'number' || !Number.isInteger(input.proposalId) || input.proposalId < 0) {
      throw new Error(`Action '${input.action}' requires a non-negative integer proposalId.`)
    }
    params.set('proposalId', String(input.proposalId))
  }

  if (input.action === 'vote') {
    if (input.voteChoice !== 'yes' && input.voteChoice !== 'no') {
      throw new Error("Action 'vote' requires voteChoice to be 'yes' or 'no'.")
    }
    params.set('choice', input.voteChoice)
  }

  if (input.walletAddress !== undefined) {
    params.set('wallet', assertValidPublicKey(input.walletAddress, 'walletAddress').toBase58())
  }

  const url = `${base}/?${params.toString()}`
  const summary =
    input.action === 'vote'
      ? `Open ComFi to sign a ${input.voteChoice!.toUpperCase()} vote on proposal #${input.proposalId} in pool ${poolKey}.`
      : input.action === 'execute_proposal' || input.action === 'finalize_proposal'
        ? `Open ComFi to sign ${input.action} for proposal #${input.proposalId} in pool ${poolKey}.`
        : `Open ComFi to sign ${input.action} in pool ${poolKey}.`

  return {
    action: input.action,
    poolAddress: poolKey,
    url,
    requiresWalletSignature: true,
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
  u128() // cumulativeBenefitPerMember
  const totalConferredCapital = u64()
  bool() // hasSnapshottedClosure
  u64() // closingVaultBasis
  u64() // closingNonConferredBasis
  u64() // closingConferredPoolCapital
  option(pubkey) // headMember
  option(pubkey) // rolloverCursor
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
  }
}

export function decodePoolSummary(
  address: string,
  dataBytes: Uint8Array,
  vaultBalanceAtomic: bigint,
  nowSeconds = Math.floor(Date.now() / 1000)
): DecodedPoolSummary {
  if (dataBytes.length !== 657) {
    throw new Error(`Invalid pool account data length: ${dataBytes.length} bytes (expected 657).`)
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

class AccountReader {
  offset = 8
  view: DataView
  bytes: Uint8Array

  constructor(bytes: Uint8Array, name: keyof typeof DISCRIMINATORS) {
    this.bytes = bytes
    if (!DISCRIMINATORS[name].every((v, i) => bytes[i] === v)) {
      throw new Error(`Invalid ${name} account discriminator.`)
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
    return toBase58(this.bytes.subarray(this.take(32), this.offset))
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

  mode(): ExecutionMode {
    return this.enum(['on_deadline', 'threshold_met'] as const)
  }

  optionKey(): string | null {
    return this.bool() ? this.key() : null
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
  const state = r.enum(['Queued', 'Open', 'Executable', 'Executed', 'Rejected', 'FundingFailed', 'PaymentFailed', 'Superseded'] as const)
  r.u8() // bump
  const executionMode = r.mode()
  const voteThresholdBps = r.u32()
  const targetIsVoter = r.remaining() > 0 ? r.bool() : false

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
    targetIsVoter,
  }
}

export function decodeMember(address: string, bytes: Uint8Array): DecodedMember {
  assertValidPublicKey(address, 'memberAddress')
  if (bytes.length !== 317) throw new Error('Truncated or unsupported Member account')
  const r = new AccountReader(bytes, 'Member')
  const pool = r.key()
  const wallet = r.key()
  const role = r.enum(['Member', 'Spender', 'Admin'] as const)
  const isFunded = r.bool()
  const depositedTotal = r.u64()
  r.take(32 + 32 + 4 + 1)
  const surplusAmount = r.u64()
  const totalWithdrawn = r.u64()
  const closureClaimed = r.bool()
  r.take(16 + 8)
  const totalContributions = r.u64()
  r.u64()
  const fundedCycle = r.u64()
  const isPaused = r.bool()
  r.optionKey() // nextMember
  const status = r.enum(['Active', 'Leaving', 'Exited', 'Evicted'] as const)
  const claimableSurplusEscrow = r.u64()
  const vouchedBy = r.optionKey()
  const lineageDepth = r.u32()
  const vouchedCount = r.u32()
  const joinedCycle = r.u64()
  const fundedCycleStreak = r.u64()
  const isMaturedVoter = r.bool()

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
      const poolInfo = await connection.getAccountInfo(poolKey, 'confirmed')
      if (!poolInfo || !poolInfo.owner.equals(programKey)) {
        throw new Error(`Pool account '${poolKey.toBase58()}' not found or not owned by ComFi program ${config.programId}.`)
      }
      const vault = toBase58(poolInfo.data.subarray(80, 112))
      const [vaultAtomic, proposalAccounts, memberAccounts] = await Promise.all([
        fetchVaultAtomic(vault),
        connection.getProgramAccounts(programKey, {
          commitment: 'confirmed',
          filters: [
            { memcmp: { offset: 0, bytes: toBase58(Uint8Array.from(DISCRIMINATORS.Proposal)) } },
            { memcmp: { offset: 8, bytes: poolKey.toBase58() } },
          ],
        }),
        connection.getProgramAccounts(programKey, {
          commitment: 'confirmed',
          filters: [
            { memcmp: { offset: 0, bytes: toBase58(Uint8Array.from(DISCRIMINATORS.Member)) } },
            { memcmp: { offset: 8, bytes: poolKey.toBase58() } },
          ],
        }),
      ])

      const pool = decodePoolSummary(poolKey.toBase58(), poolInfo.data, vaultAtomic)
      const proposals = proposalAccounts
        .map(a => decodeProposal(a.pubkey.toBase58(), a.account.data))
        .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)))
      const members = memberAccounts.map(a => decodeMember(a.pubkey.toBase58(), a.account.data))

      return { pool, proposals, members }
    },

    async getMemberStatus(poolAddress: string, walletAddress: string) {
      const poolKey = assertValidPublicKey(poolAddress, 'poolAddress').toBase58()
      const walletKey = assertValidPublicKey(walletAddress, 'walletAddress').toBase58()
      const memberAccounts = await connection.getProgramAccounts(programKey, {
        commitment: 'confirmed',
        filters: [
          { memcmp: { offset: 0, bytes: toBase58(Uint8Array.from(DISCRIMINATORS.Member)) } },
          { memcmp: { offset: 8, bytes: poolKey } },
          { memcmp: { offset: 40, bytes: walletKey } },
        ],
      })
      const member =
        memberAccounts.length > 0
          ? decodeMember(memberAccounts[0].pubkey.toBase58(), memberAccounts[0].account.data)
          : null
      return {
        poolAddress: poolKey,
        walletAddress: walletKey,
        member,
      }
    },
  }
}
