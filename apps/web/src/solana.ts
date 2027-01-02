import { readRefundPhase } from '../../../extensions/comfi-mcp/src/rollover.ts'
import type { PoolItem } from './data'
import { PublicKey, type Commitment } from '@solana/web3.js'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const POOL_DISCRIMINATOR_BS58 = 'hQrXeCntzbV' // sha256("account:Pool")[..8]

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

export type OnChainPool = {
  address: string
  id: number
  creator: string
  vault: string
  memberCap: number
  memberCount: number
  minimumDepositAtomic: bigint
  memberObligationAmountAtomic: bigint
  voteThreshold: number
  votingPeriodSeconds: bigint
  timelockSeconds: bigint
  currentCycle: bigint
  cycleDurationSeconds: bigint
  cycleStartedAt: bigint
  nextRequestId: bigint
  nextProposalId: bigint
  testingEnabled: boolean
  hasPendingConfig: boolean
  pendingVoteThreshold: number
  pendingCycleDurationSeconds: bigint
  pendingMemberObligationAmountAtomic: bigint
  spenderLimitDeadlineCycles: bigint
  withdrawalDeadlineCycles: bigint
  configModificationDeadlineCycles: bigint
  pendingSpenderLimitDeadlineCycles: bigint
  pendingWithdrawalDeadlineCycles: bigint
  pendingConfigModificationDeadlineCycles: bigint
  spenderLimitExecutionMode: ExecutionMode
  withdrawalExecutionMode: ExecutionMode
  configModificationExecutionMode: ExecutionMode
  pendingSpenderLimitExecutionMode: ExecutionMode
  pendingWithdrawalExecutionMode: ExecutionMode
  pendingConfigModificationExecutionMode: ExecutionMode
  balanceUsdc: string
  vaultBalanceAtomic: bigint
  metrics: PoolMetrics
}

export type PoolMetrics = {
  isClosing: boolean
  totalNonConferredCapital: bigint
  closeDeadlineCycles: bigint
  closeExecutionMode: ExecutionMode
  totalSettledCapital: bigint
  fundedMemberCount: number
  cumulativeBenefitPerMember: bigint
  totalConferredCapital: bigint
  hasSnapshottedClosure: boolean
  closingVaultBasis: bigint
  closingNonConferredBasis: bigint
  closingConferredPoolCapital: bigint
  headMember: string | null
  rolloverCursor: string | null
  rolloverPrevMember: string | null
  isLocked: boolean
  minQuorumMembers: number
  minQuorumBps: number
  lockedConsecutiveCycles: bigint
  autoCloseCyclesThreshold: bigint
  pendingMinQuorumMembers: number
  pendingMinQuorumBps: number
  pendingAutoCloseCyclesThreshold: bigint
  totalEscrowedSurplus: bigint
  evictionDeadlineCycles: bigint
  evictionExecutionMode: ExecutionMode
  pendingEvictionDeadlineCycles: bigint
  pendingEvictionExecutionMode: ExecutionMode
  admissionMode: 'InviteVouched' | 'Open'
  votingMaturationCycles: bigint
  proposalExecutionDelayCycles: bigint
  votingMemberCount: number
  pendingAdmissionMode: 'InviteVouched' | 'Open' | null
  pendingVotingMaturationCycles: bigint | null
  pendingProposalExecutionDelayCycles: bigint | null
  rebateRate: bigint
  rebateCap: bigint
  pendingRebateRate: bigint
  pendingRebateCap: bigint
  scanningWithdrawals: boolean
  withdrawalReserve: bigint
  pendingApprovals: bigint
  firstUnresolved: bigint
  editVersions: bigint[]
  electorate: { version: bigint; funded: number; contributors: number }
  ballot: { sequence: bigint; rosterVersion: bigint; winningDeadline: bigint; noticeSeconds: bigint }
  refundPhase?: ReturnType<typeof readRefundPhase>
  closureTally?: { fundedYes: number; fundedNo: number; contributorYes: number; contributorNo: number; available: bigint; yes: bigint; no: bigint; start: bigint; deadline: bigint; duration: bigint }
  closureTiming: { duration: bigint; notice: bigint }
}

export type ExecutionMode = 'on_deadline' | 'threshold_met'

function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64)
  const bytes = new Uint8Array(binaryString.length)
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i)
  }
  return bytes
}

// Borsh options are variable length: fields after linked-list pointers cannot use fixed offsets.
function decodeMetrics(bytes: Uint8Array): PoolMetrics {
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
  const u128 = () => { const low = u64(); return low + (u64() << 64n) }
  const tag = () => { const value = u8(); if (value > 1) throw new Error('Invalid pool boolean or option tag'); return value }
  const bool = () => tag() === 1
  const mode = (): ExecutionMode => tag() === 1 ? 'threshold_met' : 'on_deadline'
  const admission = (): PoolMetrics['admissionMode'] => tag() === 1 ? 'Open' : 'InviteVouched'
  const option = <T,>(read: () => T): T | null => tag() === 1 ? read() : null
  const pubkey = () => toBase58(bytes.subarray(take(32), offset))
  return {
    isClosing: bool(), totalNonConferredCapital: u64(), closeDeadlineCycles: u64(), closeExecutionMode: mode(),
    totalSettledCapital: u64(), fundedMemberCount: u32(), cumulativeBenefitPerMember: u128(),
    totalConferredCapital: u64(), hasSnapshottedClosure: bool(), closingVaultBasis: u64(),
    closingNonConferredBasis: u64(), closingConferredPoolCapital: u64(),
    headMember: option(pubkey), rolloverCursor: option(pubkey), rolloverPrevMember: option(pubkey), isLocked: bool(),
    minQuorumMembers: u32(), minQuorumBps: u32(), lockedConsecutiveCycles: u64(), autoCloseCyclesThreshold: u64(),
    pendingMinQuorumMembers: u32(), pendingMinQuorumBps: u32(), pendingAutoCloseCyclesThreshold: u64(),
    totalEscrowedSurplus: u64(), evictionDeadlineCycles: u64(), evictionExecutionMode: mode(),
    pendingEvictionDeadlineCycles: u64(), pendingEvictionExecutionMode: mode(), admissionMode: admission(),
    votingMaturationCycles: u64(), proposalExecutionDelayCycles: u64(), votingMemberCount: u32(),
    pendingAdmissionMode: option(admission), pendingVotingMaturationCycles: option(u64),
    pendingProposalExecutionDelayCycles: option(u64),
    rebateRate: u64(), rebateCap: u64(), pendingRebateRate: u64(), pendingRebateCap: u64(), scanningWithdrawals: bool(),
    withdrawalReserve: u64(), pendingApprovals: u64(),
    firstUnresolved: view.getBigUint64(bytes.length - 8, true),
    editVersions: Array.from({ length: 11 }, (_, i) => view.getBigUint64(bytes.length - 96 + i * 8, true)),
    electorate: { version: u64(), funded: u32(), contributors: u32() },
    ballot: { sequence: u64(), rosterVersion: u64(), winningDeadline: i64(), noticeSeconds: i64() },
    closureTiming: { duration: i64(), notice: i64() },
    ...(bytes.length === 905 && { refundPhase: readRefundPhase(bytes), closureTally: (() => {
      const fundedYes = u32(), fundedNo = u32(), contributorYes = u32(), contributorNo = u32()
      take(16) // provisional choices
      return { fundedYes, fundedNo, contributorYes, contributorNo, available: u64(), yes: u64(), no: u64(), start: i64(), deadline: i64(), duration: i64() }
    })() }),
  }
}

export function decodePoolAccountData(address: string, dataBytes: Uint8Array): Omit<OnChainPool, 'balanceUsdc' | 'vaultBalanceAtomic'> {
  if (![825, 905].includes(dataBytes.length)) {
    throw new Error(`Invalid pool account data length: ${dataBytes.length} bytes (expected 825 or 905 bytes)`)
  }

  new PublicKey(address)
  if (toBase58(dataBytes.subarray(0, 8)) !== POOL_DISCRIMINATOR_BS58) throw new Error('Invalid Pool account discriminator')

  const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength)

  // Skip 8-byte Anchor account discriminator
  const idBig = view.getBigUint64(40, true)
  const creator = toBase58(dataBytes.subarray(48, 80))
  const vault = toBase58(dataBytes.subarray(80, 112))
  const memberCap = view.getUint32(112, true)
  const memberCount = view.getUint32(116, true)
  const minimumDepositAtomic = view.getBigUint64(120, true)

  const parseModeByte = (byte: number): ExecutionMode => {
    if (byte > 1) throw new Error('Invalid pool execution mode')
    return byte === 1 ? 'threshold_met' : 'on_deadline'
  }
  const spenderLimitExecutionMode = parseModeByte(view.getUint8(267))
  const withdrawalExecutionMode = parseModeByte(view.getUint8(268))
  const configModificationExecutionMode = parseModeByte(view.getUint8(269))
  const pendingSpenderLimitExecutionMode = parseModeByte(view.getUint8(270))
  const pendingWithdrawalExecutionMode = parseModeByte(view.getUint8(271))
  const pendingConfigModificationExecutionMode = parseModeByte(view.getUint8(272))
  const memberObligationAmountAtomic = view.getBigUint64(128, true)
  const voteThreshold = view.getUint32(136, true)
  const votingPeriodSeconds = view.getBigInt64(140, true)
  const timelockSeconds = view.getBigInt64(148, true)
  const currentCycle = view.getBigUint64(156, true)
  const cycleDurationSeconds = view.getBigInt64(164, true)
  const cycleStartedAt = view.getBigInt64(172, true)
  const nextRequestId = view.getBigUint64(180, true)
  const nextProposalId = view.getBigUint64(188, true)
  const testingEnabled = view.getUint8(197) === 1
  const hasPendingConfig = view.getUint8(198) === 1
  const pendingVoteThreshold = view.getUint32(199, true)
  const pendingCycleDurationSeconds = view.getBigInt64(203, true)
  const pendingMemberObligationAmountAtomic = view.getBigUint64(211, true)
  const spenderLimitDeadlineCycles = view.getBigUint64(219, true)
  const withdrawalDeadlineCycles = view.getBigUint64(227, true)
  const configModificationDeadlineCycles = view.getBigUint64(235, true)
  const pendingSpenderLimitDeadlineCycles = view.getBigUint64(243, true)
  const pendingWithdrawalDeadlineCycles = view.getBigUint64(251, true)
  const pendingConfigModificationDeadlineCycles = view.getBigUint64(259, true)

  const metrics = decodeMetrics(dataBytes)
  quorumHealth(metrics, memberCount)
  if (idBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Pool ID exceeds safe integer range')
  return {
    metrics,
    address,
    id: Number(idBig),
    creator,
    vault,
    memberCap,
    memberCount,
    minimumDepositAtomic,
    memberObligationAmountAtomic,
    voteThreshold,
    votingPeriodSeconds,
    timelockSeconds,
    currentCycle,
    cycleDurationSeconds,
    cycleStartedAt,
    nextRequestId,
    nextProposalId,
    testingEnabled,
    hasPendingConfig,
    pendingVoteThreshold,
    pendingCycleDurationSeconds,
    pendingMemberObligationAmountAtomic,
    spenderLimitDeadlineCycles,
    withdrawalDeadlineCycles,
    configModificationDeadlineCycles,
    pendingSpenderLimitDeadlineCycles,
    pendingWithdrawalDeadlineCycles,
    pendingConfigModificationDeadlineCycles,
    spenderLimitExecutionMode,
    withdrawalExecutionMode,
    configModificationExecutionMode,
    pendingSpenderLimitExecutionMode,
    pendingWithdrawalExecutionMode,
    pendingConfigModificationExecutionMode,
  }
}

export async function fetchVaultBalanceAtomic(rpcUrl: string, vaultPubkey: string, commitment?: Commitment): Promise<bigint> {
  if (!rpcUrl) throw new Error('Missing rpcUrl in fetchVaultBalance')
  if (!vaultPubkey) throw new Error('Missing vaultPubkey in fetchVaultBalance')

  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'getTokenAccountBalance',
      params: commitment ? [vaultPubkey, { commitment }] : [vaultPubkey],
    }),
  })

  if (!response.ok) {
    throw new Error(`Solana RPC HTTP error ${response.status} fetching vault balance`)
  }

  const json = await response.json() as { result?: { value?: { uiAmountString?: string; amount?: string } }; error?: { message: string } }
  if (json.error) {
    throw new Error(`Solana RPC error fetching vault balance for ${vaultPubkey}: ${json.error.message}`)
  }

  const amount = json.result?.value?.amount
  if (amount == null || !/^\d+$/.test(amount)) throw new Error('Invalid or missing vault token amount')
  return BigInt(amount)
}

export function formatUsdc(atomic: bigint): string {
  if (typeof atomic !== 'bigint' || atomic < 0n) throw new Error('Invalid USDC atomic amount')
  // Round to cents without converting u64 values to floating point.
  const cents = (atomic + 5_000n) / 10_000n
  return `$${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`
}

export function formatExactUsdc(atomic: bigint): string {
  const whole = (atomic / 1_000_000n).toLocaleString('en-US')
  const fraction = (atomic % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')
  return `$${whole}.${fraction}`
}

export async function fetchVaultBalance(rpcUrl: string, vaultPubkey: string): Promise<string> {
  return formatUsdc(await fetchVaultBalanceAtomic(rpcUrl, vaultPubkey))
}

export function poolFromAccount(address: string, base64: string, vaultBalanceAtomic: string): OnChainPool {
  if (!base64) throw new Error('Missing pool account data')
  if (!/^\d+$/.test(vaultBalanceAtomic)) throw new Error('Invalid vault atomic amount')
  const pool = decodePoolAccountData(address, base64ToUint8Array(base64))
  const balance = BigInt(vaultBalanceAtomic)
  return { ...pool, vaultBalanceAtomic: balance, balanceUsdc: formatUsdc(balance) }
}

export async function fetchOnChainPools(rpcUrl: string, programId: string): Promise<OnChainPool[]> {
  if (!rpcUrl) throw new Error('Missing required argument: rpcUrl')
  if (!programId) throw new Error('Missing required argument: programId')

  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getProgramAccounts',
      params: [
        programId,
        {
          encoding: 'base64',
          filters: [{ memcmp: { offset: 0, bytes: POOL_DISCRIMINATOR_BS58 } }],
        },
      ],
    }),
  })

  if (!response.ok) {
    throw new Error(`Solana RPC returned status ${response.status} when querying program accounts`)
  }

  const json = await response.json() as {
    result?: Array<{ pubkey: string; account: { data: [string, string] } }>
    error?: { message: string }
  }

  if (json.error) {
    throw new Error(`Solana RPC error: ${json.error.message}`)
  }

  if (!Array.isArray(json.result)) throw new Error('Invalid or missing program accounts result')
  const rawList = json.result
  const poolsWithoutBalance = rawList.map(item => {
    const rawBytes = base64ToUint8Array(item.account.data[0])
    return decodePoolAccountData(item.pubkey, rawBytes)
  })

  // Sort by pool ID ascending
  poolsWithoutBalance.sort((a, b) => a.id - b.id)

  // Fetch balances in parallel
  const pools: OnChainPool[] = await Promise.all(
    poolsWithoutBalance.map(async pool => {
      const vaultBalanceAtomic = await fetchVaultBalanceAtomic(rpcUrl, pool.vault)
      return { ...pool, vaultBalanceAtomic, balanceUsdc: formatUsdc(vaultBalanceAtomic) }
    })
  )

  return pools
}

export function quorumHealth(metrics: PoolMetrics, memberCount: number) {
  if (!metrics || ![memberCount, metrics.fundedMemberCount, metrics.votingMemberCount, metrics.minQuorumMembers, metrics.minQuorumBps]
    .every(value => Number.isSafeInteger(value) && value >= 0)
    || metrics.fundedMemberCount > memberCount || metrics.votingMemberCount > memberCount || metrics.minQuorumBps > 10_000
    || typeof metrics.lockedConsecutiveCycles !== 'bigint' || metrics.lockedConsecutiveCycles < 0n
    || typeof metrics.autoCloseCyclesThreshold !== 'bigint' || metrics.autoCloseCyclesThreshold < 0n) {
    throw new Error('Invalid quorum member counts or basis points')
  }
  const participationBps = Math.floor(metrics.fundedMemberCount * 10_000 / Math.max(memberCount, 1))
  return {
    participationBps,
    satisfied: metrics.fundedMemberCount >= metrics.minQuorumMembers && participationBps >= metrics.minQuorumBps,
    cyclesUntilAutoClose: metrics.autoCloseCyclesThreshold === 0n ? null :
      (metrics.autoCloseCyclesThreshold > metrics.lockedConsecutiveCycles ? metrics.autoCloseCyclesThreshold - metrics.lockedConsecutiveCycles : 0n),
  }
}

const ICONS = ['✦', '♣', '☻', '★', '◆', '✺']
const ACCENTS = ['coral', 'lime', 'sky', 'violet']

export function onChainPoolToPoolItem(pool: OnChainPool, currentWalletPubkey?: string): PoolItem {
  const icon = ICONS[pool.id % ICONS.length]
  const accent = ACCENTS[pool.id % ACCENTS.length]
  const formattedMinDeposit = formatUsdc(pool.minimumDepositAtomic)

  return {
    id: `pool-${pool.id}`,
    icon,
    accent,
    name: `Community Pool #${pool.id}`,
    role: 'Membership not loaded',
    status: `${pool.metrics?.isClosing ? 'Closing' : pool.metrics?.isLocked ? 'Locked' : 'Active'} · Cycle ${pool.currentCycle.toString()}`,
    balance: pool.balanceUsdc,
    funds: `${pool.memberCount} of ${pool.memberCap}`,
    nextDate: pool.metrics?.isClosing ? 'Pool closing' : new Date(Number(pool.cycleStartedAt + pool.cycleDurationSeconds) * 1000).toLocaleString(),
    proposals: Number(pool.nextProposalId),
    requests: Number(pool.nextRequestId),
    cap: pool.memberCap,
    slots: pool.memberCap - pool.memberCount,
    address: pool.address,
    vault: pool.vault,
    creator: pool.creator,
    onChain: true,
    minimumDeposit: formattedMinDeposit,
    voteThreshold: pool.voteThreshold,
    votingPeriodSeconds: Number(pool.votingPeriodSeconds),
    timelockSeconds: Number(pool.timelockSeconds),
    currentCycle: Number(pool.currentCycle),
    cycleStartedAt: Number(pool.cycleStartedAt),
    chain: pool,
    cycleDurationSeconds: Number(pool.cycleDurationSeconds),
    memberObligationAmount: pool.memberObligationAmountAtomic ? `$${(Number(pool.memberObligationAmountAtomic) / 1e6).toFixed(2)}` : undefined,
    admissionMode: (pool as any).admissionMode ?? 'InviteVouched',
  }
}
