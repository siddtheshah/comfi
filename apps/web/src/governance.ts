import { fetchOperatorState, type OperatorState, AccountReader, readProposalTerms, selectMemberImage, decodeWithdrawal, DISCRIMINATORS, fetchOutcomes, readProgress, type RolloverProgress, type Withdrawal, type WithdrawalOutcome } from '../../../extensions/comfi-mcp/src/rollover.ts'
export { decodeWithdrawal, type Withdrawal }
import { Buffer } from 'buffer'
import { Connection, PublicKey, SystemProgram, Transaction, TransactionInstruction, type AccountMeta } from '@solana/web3.js'
import {
  AUTOMATION_DISCRIMINATORS,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  decodeAutomationInstallation,
  decodeAutomationProposalSpec,
  deriveDispatchAuthorityPda,
  deriveProgramDataAddress,
  deriveProposalSpecPda,
  type AutomationInstallation,
  type AutomationProposalSpec,
} from './automation-chain.ts'
import { decodePoolAccountData, fetchVaultBalanceAtomic, formatUsdc, toBase58, type OnChainPool, type ExecutionMode } from './solana.ts'

export const genericProposalKinds = ['SetSpenderLimit', 'ApproveWithdrawal', 'ConfigurationModification', 'ClosePool', 'EvictMember', 'AdmitMember'] as const
export const automationProposalKinds = ['InstallAutomation', 'ConfigureAutomation', 'InvokeAutomation', 'UninstallAutomation'] as const
export const proposalKinds = [...genericProposalKinds, ...automationProposalKinds] as const
export type ProposalKind = typeof proposalKinds[number]
export type Configuration = {
  voteThreshold: number; cycleDurationSeconds: bigint; memberObligationAmount: bigint
  spenderLimitDeadlineCycles: bigint; withdrawalDeadlineCycles: bigint; configModificationDeadlineCycles: bigint
  spenderLimitExecutionMode: ExecutionMode; withdrawalExecutionMode: ExecutionMode; configModificationExecutionMode: ExecutionMode
  rebateRate: bigint; rebateCap: bigint
}
export type ProposalAction =
  | { kind: 'SetSpenderLimit'; member: string; cap: bigint }
  | { kind: 'ApproveWithdrawal'; request: string }
  | ({ kind: 'ConfigurationModification' } & Configuration)
  | { kind: 'ClosePool' }
  | { kind: 'EvictMember'; member: string }
  | { kind: 'AdmitMember'; candidateWallet: string; vouchedBy: string }
  | { kind: 'InstallAutomation'; installation: string; specHashHex: string }
  | { kind: 'ConfigureAutomation'; installation: string; specHashHex: string }
  | { kind: 'InvokeAutomation'; installation: string; specHashHex: string }
  | { kind: 'UninstallAutomation'; installation: string }
export type ProposalState = 'Queued' | 'Open' | 'Executable' | 'Executed' | 'Rejected' | 'FundingFailed' | 'PaymentFailed' | 'Superseded' | 'Failed'
export type ProposalOrigin = 'member' | 'automation'
export type Proposal = { address: string; pool: string; id: bigint; proposer: string; origin: ProposalOrigin; action: ProposalAction; yesVotes: number; noVotes: number; votingCycle: bigint; deadlineCycle: bigint; executableCycle: bigint; deadline: bigint; executableAfter: bigint; state: ProposalState; executionMode: ExecutionMode; voteThreshold: number; targetIsVoter?: boolean; actionBinding: string | null; terms: ReturnType<typeof readProposalTerms> }
export type VotingMember = {
  address: string
  pool: string
  wallet: string
  role: string
  isFunded: boolean
  depositedTotal: bigint
  totalContributions: bigint
  surplusCycle: bigint
  fundedCycle: bigint
  isPaused: boolean
  nextMember: string | null
  status: string
  fundedCycleStreak: bigint
  isMaturedVoter: boolean
  surplusAmount: bigint
  totalWithdrawn: bigint
  lastBenefitIndex: bigint
  cumulativeBenefitReceived: bigint
  closureClaimed: boolean
  claimableSurplusEscrow: bigint
  vouchedBy: string | null
  lineageDepth: number
  vouchedCount: number
  closureHistory?: { version: bigint; funded: boolean; contributor: boolean }[]
  joinedCycle: bigint
}
export type SpenderCycle = { address: string; pool: string; member: string; cycle: bigint; cap: bigint; spent: bigint }
type VotingElectorate = { governanceVoters: number; closureVoters: number }
export type GovernanceSnapshot = {
  operator?: OperatorState
  limits?: SpenderCycle[]
  pool: OnChainPool
  proposals: Proposal[]
  members: VotingMember[]
  withdrawals: Withdrawal[]
  progress?: RolloverProgress | null
  outcomes?: WithdrawalOutcome[]
  receipts: { proposal: string; voter: string; approve?: boolean }[]
  now: bigint
  usdcMint?: string
  installations?: AutomationInstallation[]
  automationSpecs?: Record<string, AutomationProposalSpec>
  programDataByProgram?: Record<string, string | null>
  cycleElectorates?: Record<string, VotingElectorate | undefined>
}
export type TreasurySnapshot = {
  operator?: OperatorState
  pool: ReturnType<typeof decodePoolAccountData>
  members: VotingMember[]
  withdrawals: Withdrawal[]
  progress: RolloverProgress | null
  proposals: Proposal[]
  outcomes: WithdrawalOutcome[]
  limits: SpenderCycle[]
  now: bigint | null
}
const discriminators = {
  ...DISCRIMINATORS,
  SpenderCycle: [47,1,233,79,52,227,162,63],
  CycleElectorate: [171,234,125,137,204,75,207,47],
}
class Reader {
  offset = 8
  view: DataView
  bytes: Uint8Array
  constructor(bytes: Uint8Array, name: keyof typeof discriminators) {
    this.bytes = bytes
    if (!discriminators[name].every((v, i) => bytes[i] === v)) throw new Error(`Invalid ${name} discriminator`)
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  remaining() { return this.bytes.length - this.offset }
  take(n: number) { const start = this.offset; if (start + n > this.bytes.length) throw new Error('Truncated governance account'); this.offset += n; return start }
  u8() { return this.view.getUint8(this.take(1)) }
  u32() { return this.view.getUint32(this.take(4), true) }
  u64() { return this.view.getBigUint64(this.take(8), true) }
  u128() { const low = this.u64(); return low + (this.u64() << 64n) }
  i64() { return this.view.getBigInt64(this.take(8), true) }
  bytes32() { return this.bytes.subarray(this.take(32), this.offset) }
  hex32() { return Buffer.from(this.bytes32()).toString('hex') }
  key() { return toBase58(this.bytes32()) }
  enum<T>(values: readonly T[]): T { const value = values[this.u8()]; if (value === undefined) throw new Error('Invalid governance enum tag'); return value }
  bool() { return this.enum([false, true]) }
  mode(): ExecutionMode { return this.enum(['on_deadline', 'threshold_met'] as const) }
  optionKey() { return this.bool() ? this.key() : null }
}
export function decodeProposal(address: string, bytes: Uint8Array, automationProposers?: ReadonlySet<string>): Proposal {
  new PublicKey(address)
  const r = new AccountReader(bytes, 'Proposal')
  const pool = r.key(), id = r.u64(), proposer = r.key(), kind = r.enum(proposalKinds)
  let action: ProposalAction
  switch (kind) {
    case 'SetSpenderLimit': action = { kind, member: r.key(), cap: r.u64() }; break
    case 'ApproveWithdrawal': action = { kind, request: r.key() }; break
    case 'EvictMember': action = { kind, member: r.key() }; break
    case 'InstallAutomation':
    case 'ConfigureAutomation':
    case 'InvokeAutomation':
      action = { kind, installation: r.key(), specHashHex: r.hex32() }
      break
    case 'UninstallAutomation':
      action = { kind, installation: r.key() }
      break
    case 'AdmitMember': action = { kind, candidateWallet: r.key(), vouchedBy: r.key() }; break
    case 'ClosePool': action = { kind }; break
    case 'ConfigurationModification': action = { kind, voteThreshold: r.u32(), cycleDurationSeconds: r.i64(), memberObligationAmount: r.u64(), spenderLimitDeadlineCycles: r.u64(), withdrawalDeadlineCycles: r.u64(), configModificationDeadlineCycles: r.u64(), spenderLimitExecutionMode: r.mode(), withdrawalExecutionMode: r.mode(), configModificationExecutionMode: r.mode(), rebateRate: r.u64(), rebateCap: r.u64() }; break
  }
  const yesVotes = r.u32(), noVotes = r.u32(), votingCycle = r.u64(), deadlineCycle = r.u64(), executableCycle = r.u64(), deadline = r.i64(), executableAfter = r.i64()
  const state = r.enum(['Queued', 'Open', 'Executable', 'Executed', 'Rejected', 'FundingFailed', 'PaymentFailed', 'Superseded', 'Failed'] as const)
  r.u8() // bump
  const executionMode = r.mode(), voteThreshold = r.u32()
  if (voteThreshold < 100 || voteThreshold > 10_000) throw new Error('Invalid proposal vote threshold')
  const targetIsVoter = r.bool(), actionBinding = r.optionKey(), terms = readProposalTerms(r)
  const origin: ProposalOrigin = automationProposers?.has(proposer) ? 'automation' : 'member'
  return { address, pool, id, proposer, origin, action, yesVotes, noVotes, votingCycle, deadlineCycle, executableCycle, deadline, executableAfter, state, executionMode, voteThreshold, targetIsVoter, actionBinding, terms }
}
export function decodeVotingMember(address: string, bytes: Uint8Array, committedCycle: bigint): VotingMember {
  new PublicKey(address)
  const r = new Reader(selectMemberImage(bytes, committedCycle), 'Member')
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
export function decodeSpenderCycle(address: string, bytes: Uint8Array): SpenderCycle {
  new PublicKey(address)
  const r = new Reader(bytes, 'SpenderCycle')
  const pool = r.key(), member = r.key(), cycle = r.u64(), cap = r.u64(), spent = r.u64()
  r.u8() // bump
  return { address, pool, member, cycle, cap, spent }
}

const accountFilter = (name: keyof typeof discriminators) => ({ memcmp: { offset: 0, bytes: toBase58(Uint8Array.from(discriminators[name])) } })
const poolFilter = (address: string) => ({ memcmp: { offset: 8, bytes: address } })

function failedApprovals(proposals: Proposal[]) {
  return proposals.flatMap(p => p.action.kind === 'ApproveWithdrawal' && (p.state === 'FundingFailed' || p.state === 'PaymentFailed')
    ? [{ approval: p.address, request: p.action.request }] : [])
}

export async function fetchTreasury(connection: Connection, programId: string, address: string): Promise<TreasurySnapshot> {
  const program = new PublicKey(programId), key = new PublicKey(address)
  async function readPool() {
    const { context, value } = await connection.getAccountInfoAndContext(key, 'confirmed')
    if (!value || !value.owner.equals(program)) throw new Error('Pool account missing or owned by another program')
    return { slot: context.slot, pool: decodePoolAccountData(address, value.data) }
  }

  let observed = await readPool()
  const config = { commitment: 'confirmed', withContext: true } as const
  const filters = (name: keyof typeof discriminators) => [accountFilter(name), poolFilter(address)]

  for (let attempt = 0; attempt < 3; attempt++) {
    const cycle = observed.pool.currentCycle
    const [current, memberAccounts, requestAccounts, progressAccounts, proposalAccounts, cycleAccounts] = await Promise.all([
      readPool(),
      connection.getProgramAccounts(program, { ...config, filters: filters('Member') }),
      connection.getProgramAccounts(program, { ...config, filters: filters('WithdrawalRequest') }),
      connection.getProgramAccounts(program, { ...config, filters: filters('RolloverProgress') }),
      connection.getProgramAccounts(program, { ...config, filters: filters('Proposal') }),
      connection.getProgramAccounts(program, { ...config, filters: [
        ...filters('SpenderCycle'), { memcmp: { offset: 72, bytes: toBase58(u64(cycle)) } },
      ] }),
    ])
    // A shared slot keeps the pool benefit index and member balances consistent
    // across spends and rollovers. The limit filter must target that slot's cycle.
    if (current.slot < observed.slot || current.pool.currentCycle !== cycle
      || [memberAccounts, requestAccounts, progressAccounts, proposalAccounts, cycleAccounts].some(result => result.context.slot !== current.slot)) {
      if (current.slot >= observed.slot) observed = current
      continue
    }

    const { pool, slot } = current
    const members = memberAccounts.value.map(a => decodeVotingMember(a.pubkey.toBase58(), a.account.data, cycle))
    const withdrawals = requestAccounts.value.map(a => decodeWithdrawal(a.pubkey.toBase58(), a.account.data))
      .sort((left, right) => left.id > right.id ? -1 : left.id < right.id ? 1 : 0)
    const progress = readProgress(program, address, progressAccounts.value)
    const proposals = proposalAccounts.value.map(a => decodeProposal(a.pubkey.toBase58(), a.account.data))
    const limits = cycleAccounts.value.map(a => decodeSpenderCycle(a.pubkey.toBase58(), a.account.data))
    if ([...members, ...withdrawals, ...limits, ...proposals].some(account => account.pool !== address)) throw new Error('Treasury account belongs to another pool')
    if (limits.some(limit => limit.cycle !== pool.currentCycle)) throw new Error('Spender authorization belongs to another cycle')

    const outcomes = await fetchOutcomes(connection, program, failedApprovals(proposals), slot)
    const time = await connection.getBlockTime(slot)
    const operator = await fetchOperatorState(connection, program, address, slot)
    return { pool, operator, members, withdrawals, limits, progress, outcomes, proposals, now: time === null ? null : BigInt(time) }
  }

  throw new Error('RPC did not provide treasury accounts from the same confirmed slot')
}

export async function fetchGovernance(connection: Connection, programId: string, address: string): Promise<GovernanceSnapshot> {
  const program = new PublicKey(programId), key = new PublicKey(address)
  const info = await connection.getAccountInfo(key, 'confirmed')
  if (!info || !info.owner.equals(program)) throw new Error('Pool account missing or owned by another program')
  const decoded = decodePoolAccountData(address, info.data)
  const balance = await fetchVaultBalanceAtomic(connection.rpcEndpoint, decoded.vault, 'confirmed')
  const [lists, installationAccounts, specAccounts, operator, limitAccounts] = await Promise.all([
    Promise.all((['Proposal', 'Member', 'WithdrawalRequest', 'RolloverProgress'] as const).map(name => connection.getProgramAccounts(program, { commitment: 'confirmed', filters: [accountFilter(name), poolFilter(address)] }))),
    connection.getProgramAccounts(program, {
      commitment: 'confirmed',
      filters: [{ memcmp: { offset: 0, bytes: toBase58(AUTOMATION_DISCRIMINATORS.AutomationInstallation) } }, poolFilter(address)],
    }),
    connection.getProgramAccounts(program, {
      commitment: 'confirmed',
      filters: [{ memcmp: { offset: 0, bytes: toBase58(AUTOMATION_DISCRIMINATORS.AutomationProposalSpec) } }, poolFilter(address)],
    }),
    fetchOperatorState(connection, program, address),
    connection.getProgramAccounts(program, { commitment: 'confirmed', filters: [
      accountFilter('SpenderCycle'), poolFilter(address),
      { memcmp: { offset: 72, bytes: toBase58(u64(decoded.currentCycle)) } },
    ] }),
  ])
  const limits = limitAccounts.map(a => decodeSpenderCycle(a.pubkey.toBase58(), a.account.data))
  if (limits.some(l => l.pool !== address || l.cycle !== decoded.currentCycle)) throw new Error('Invalid current spending limit')
  const installations = installationAccounts.map(a => decodeAutomationInstallation(a.pubkey.toBase58(), a.account.data))
  const installationSet = new Set(installations.map(i => i.address))
  const automationSpecs: Record<string, AutomationProposalSpec> = {}
  for (const acc of specAccounts) {
    const parsedSpec = decodeAutomationProposalSpec(acc.pubkey.toBase58(), acc.account.data)
    automationSpecs[parsedSpec.specHashHex] = parsedSpec
  }
  const uniqueImplPrograms = [...new Set(installations.map(i => i.implementationProgram))]
  const programDataByProgram: Record<string, string | null> = {}
  await Promise.all(uniqueImplPrograms.map(async impl => {
    const implKey = new PublicKey(impl)
    const progInfo = await connection.getAccountInfo(implKey, 'confirmed')
    programDataByProgram[impl] = progInfo?.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID)
      ? deriveProgramDataAddress(implKey).toBase58()
      : null
  }))
  const proposals = lists[0].map(a => decodeProposal(a.pubkey.toBase58(), a.account.data, installationSet)).sort((a,b) => a.id > b.id ? -1 : a.id < b.id ? 1 : 0)
  const expiredCycles = new Set(proposals.flatMap(p =>
    (p.state === 'Open' || p.state === 'Queued') && p.deadlineCycle < decoded.currentCycle ? [p.deadlineCycle] : []))
  const cycleElectorates: GovernanceSnapshot['cycleElectorates'] = {}
  await Promise.all([...expiredCycles].map(async cycle => {
    const account = await connection.getAccountInfo(deriveCycleElectoratePda(program, key, cycle), 'confirmed')
    if (!account || (account.owner.equals(SystemProgram.programId) && account.data.length === 0)) return
    if (!account.owner.equals(program)) throw new Error('Invalid cycle electorate owner')
    const reader = new Reader(account.data, 'CycleElectorate')
    if (reader.bool()) cycleElectorates[cycle.toString()] = { governanceVoters: reader.u32(), closureVoters: reader.u32() }
  }))
  const members = lists[1].map(a => decodeVotingMember(a.pubkey.toBase58(), a.account.data, decoded.currentCycle))
  const withdrawals = lists[2].map(a => decodeWithdrawal(a.pubkey.toBase58(), a.account.data))
  if ([...proposals, ...members, ...withdrawals].some(record => record.pool !== address)) throw new Error('Governance account belongs to another pool')
  const progress = readProgress(program, address, lists[3])
  const outcomes = await fetchOutcomes(connection, program, failedApprovals(proposals))
  const receiptLists = await Promise.all(proposals.map(p => connection.getProgramAccounts(program, { commitment: 'confirmed', filters: [accountFilter('VoteReceipt'), { memcmp: { offset: 8, bytes: p.address } }] })))
  const receipts = receiptLists.flat().map(a => { const r = new Reader(a.account.data, 'VoteReceipt'); const proposal = r.key(), voter = r.key(), approve = r.bool(); r.u8(); return { proposal, voter, approve } })
  const [globalPda] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
  const [currentPool, slot, globalInfo] = await Promise.all([
    connection.getAccountInfo(key, 'confirmed'),
    connection.getSlot('confirmed'),
    connection.getAccountInfo(globalPda, 'confirmed'),
  ])
  const time = await connection.getBlockTime(slot)
  if (!currentPool?.owner.equals(program) || !info.data.equals(currentPool.data)) {
    throw new Error('Pool changed while loading governance. Refresh before signing.')
  }
  if (time === null) throw new Error('RPC did not provide chain time')
  const usdcMint = globalInfo?.owner.equals(program) && globalInfo.data.length === 114
    && globalInfo.data.subarray(0, 8).equals(Buffer.from([149, 8, 156, 202, 160, 252, 176, 217])) // GlobalConfig
    ? toBase58(globalInfo.data.subarray(40, 72)) : undefined
  return {
    pool: { ...decoded, vaultBalanceAtomic: balance, balanceUsdc: formatUsdc(balance) },
    proposals, operator, limits,
    members,
    withdrawals,
    progress,
    outcomes,
    receipts,
    now: BigInt(time),
    usdcMint,
    installations,
    automationSpecs,
    programDataByProgram,
    cycleElectorates,
  }
}
function metrics(pool: OnChainPool) { if (!pool.metrics) throw new Error('Governance requires the current pool account layout'); return pool.metrics }
function governanceVoterCount(m: ReturnType<typeof metrics>) {
  return m.votingMaturationCycles === 0n && m.votingMemberCount === 0
    ? m.fundedMemberCount
    : m.votingMemberCount
}
export function isAutomationProposalKind(kind: ProposalKind): boolean {
  return (automationProposalKinds as readonly string[]).includes(kind)
}
export function requiredVotes(pool: OnChainPool, p: Proposal): number {
  return requiredVotesForElectorate(p, liveElectorate(pool))
}
function liveElectorate(pool: OnChainPool): VotingElectorate {
  const m = metrics(pool)
  return { governanceVoters: governanceVoterCount(m), closureVoters: m.fundedMemberCount || pool.memberCount }
}
function requiredVotesForElectorate(p: Proposal, electorate: VotingElectorate): number {
  if (!Number.isInteger(p.voteThreshold) || p.voteThreshold < 100 || p.voteThreshold > 10_000) throw new Error('Invalid proposal vote threshold')
  const critical = ['SetSpenderLimit', 'ConfigurationModification', 'EvictMember', 'InstallAutomation'].includes(p.action.kind)
  const bps = Math.max(p.voteThreshold, critical ? 6667 : 5001)
  if (p.terms.tally) return Math.ceil((p.yesVotes + p.noVotes) * bps / 10000)
  const count = p.action.kind === 'ClosePool' ? electorate.closureVoters
    : electorate.governanceVoters - (p.action.kind === 'EvictMember' && p.targetIsVoter ? 1 : 0)
  const duration = p.deadlineCycle < p.votingCycle ? 1n : p.deadlineCycle - p.votingCycle + 1n
  return Number((BigInt(Math.max(1, count)) * duration * BigInt(bps) + 9999n) / 10_000n)
}
function isGovernanceCycleCurrent(pool: OnChainPool, now: bigint) {
  if (typeof now !== 'bigint' || now < 0n) throw new Error('Invalid chain time')
  const m = metrics(pool)
  return !(m.ballot.winningDeadline > 0n && now >= m.ballot.winningDeadline) && !m.scanningWithdrawals && !m.rolloverCursor && (pool.testingEnabled || m.isClosing || now < pool.cycleStartedAt + pool.cycleDurationSeconds)
}
export function withdrawalIntent(snapshot: GovernanceSnapshot, proposal: Proposal) {
  const { action, terms } = proposal
  if (action.kind !== 'ApproveWithdrawal' || !snapshot.usdcMint) return
  const request = snapshot.withdrawals.find(r => r.address === action.request && r.pool === snapshot.pool.address
    && r.id === terms.targetVersion && r.requiresProposal && r.amount > 0n && r.recipient !== snapshot.pool.vault)
  if (request) return { request, mint: snapshot.usdcMint }
}

export function isBudgetProposal(p: Proposal) {
  return p.action.kind === 'ApproveWithdrawal' || p.action.kind === 'SetSpenderLimit' || p.terms.group === 'Budget'
}
export function proposalEligibility(pool: OnChainPool, p: Proposal, now: bigint, deadlineElectorate?: VotingElectorate) {
  if (p.pool !== pool.address) throw new Error('Proposal belongs to another pool')
  const cycleCurrent = isGovernanceCycleCurrent(pool, now)
  const m = metrics(pool)
  const deadlineReached = pool.currentCycle > p.deadlineCycle
  const electorate = deadlineReached ? deadlineElectorate : liveElectorate(pool)
  const tally = p.terms.tally
  const required = tally ? requiredVotes(pool, p) : electorate && requiredVotesForElectorate(p, electorate)
  const complete = tally && !tally.nextMember && BigInt(tally.completed) === p.deadlineCycle - p.votingCycle + 1n
  const cast = p.yesVotes + p.noVotes
  if (tally && cast > tally.available) throw new Error('Invalid proposal tally')
  const hasElectorate = electorate !== undefined && (p.action.kind === 'ClosePool' || electorate.governanceVoters > 0)
  const turnout = tally ? complete && tally.available > 0 && cast * 10000 >= tally.available * tally.turnoutBps : hasElectorate
  const passed = !!turnout && required !== undefined && p.yesVotes >= required && p.yesVotes > p.noVotes
  const allowed = cycleCurrent && (!m.isLocked || p.action.kind === 'ClosePool')
  const pending = p.state === 'Queued' || p.state === 'Open'
  const legacy = p.action.kind === 'ClosePool'
  const canFinalize = !legacy && !m.isClosing && allowed && !m.rolloverCursor && pending && (tally ? !!complete && deadlineReached : deadlineReached || (p.executionMode === 'threshold_met' && passed))
  const canExecute = !m.isClosing && (legacy
    ? p.state === 'Executable' || (pending && (now >= p.deadline || (pool.currentCycle >= p.votingCycle && p.executionMode === 'threshold_met' && passed)))
    : !isBudgetProposal(p) && allowed && p.state === 'Executable' && pool.currentCycle >= p.executableCycle && now >= p.executableAfter)
  const canVote = (!legacy || now < p.deadline) && allowed && !m.isClosing && hasElectorate && pending && pool.currentCycle >= p.votingCycle && pool.currentCycle <= p.deadlineCycle
  const status = pending && pool.currentCycle >= p.votingCycle ? 'Open' : p.state
  return { required, passed, cycleCurrent, canFinalize, canExecute, canVote, status }
}
export function votingPower(pool: OnChainPool, member: VotingMember | undefined, action: ProposalAction, creating = false) {
  const m = metrics(pool)
  if (!member || member.pool !== pool.address || member.status !== 'Active') return { eligible: false, reason: 'An active pool membership is required.' }
  if (m.isClosing) return { eligible: false, reason: 'This pool is closing.' }
  if (m.isLocked && action.kind !== 'ClosePool') return { eligible: false, reason: 'Only closure governance is available while locked.' }
  if (!creating && action.kind === 'EvictMember' && (action.member === member.address || action.member === member.wallet)) return { eligible: false, reason: 'The eviction target cannot vote on this proposal.' }
  if (action.kind === 'ClosePool' && m.fundedMemberCount === 0) return { eligible: member.totalContributions > 0n, reason: member.totalContributions > 0n ? 'Contributor closure vote: 1 vote.' : 'Prior contributions are required.' }
  if (!member.isFunded || member.fundedCycle !== pool.currentCycle || member.depositedTotal < pool.memberObligationAmountAtomic) return { eligible: false, reason: 'You must be funded for the current cycle.' }
  if (action.kind === 'ClosePool') return { eligible: true, reason: 'Funded members can vote for closure.' }
  if (m.votingMaturationCycles > 0n && !member.isMaturedVoter) return { eligible: false, reason: 'Your funded streak has not matured for voting.' }
  if (isAutomationProposalKind(action.kind)) return { eligible: true, reason: 'Eligible to vote on this automation governance action.' }
  return { eligible: true, reason: '1 member = 1 vote. Streak establishes eligibility, not extra weight.' }
}
export function deriveCycleElectoratePda(program: PublicKey, pool: PublicKey, cycle: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('cycle-electorate'), pool.toBuffer(), u64(cycle)], program)[0]
}
function u64(value: bigint, signed = false) {
  if (typeof value !== 'bigint' || value < (signed ? -(1n << 63n) : 0n) || value > (signed ? (1n << 63n) - 1n : (1n << 64n) - 1n)) throw new Error('Invalid 64-bit integer')
  const b = Buffer.alloc(8); const view = new DataView(b.buffer, b.byteOffset, b.byteLength); if (signed) view.setBigInt64(0, value, true); else view.setBigUint64(0, value, true); return b
}
function keyBytes(value: string) { return new PublicKey(value).toBuffer() }
function hex32Bytes(value: string) {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new Error('Expected a 32-byte hex digest')
  return Buffer.from(value, 'hex')
}
export function parseUsdc(value: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new Error('Enter a non-negative USDC amount with at most 6 decimals')
  const [whole, fraction = ''] = value.split('.')
  const amount = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0')); u64(amount); return amount
}
export function encodeAction(action: ProposalAction): Buffer {
  const tag = proposalKinds.indexOf(action.kind)
  if (tag < 0) throw new Error('Unsupported proposal action')
  let payload: Buffer[] = []
  const mode = (v: ExecutionMode) => { if (!['on_deadline', 'threshold_met'].includes(v)) throw new Error('Invalid execution mode'); return Buffer.from([v === 'threshold_met' ? 1 : 0]) }
  switch (action.kind) {
    case 'SetSpenderLimit': payload = [keyBytes(action.member), u64(action.cap)]; break
    case 'ApproveWithdrawal': payload = [keyBytes(action.request)]; break
    case 'EvictMember': payload = [keyBytes(action.member)]; break
    case 'InstallAutomation':
    case 'ConfigureAutomation':
    case 'InvokeAutomation':
      payload = [keyBytes(action.installation), hex32Bytes(action.specHashHex)]
      break
    case 'UninstallAutomation':
      payload = [keyBytes(action.installation)]
      break
    case 'AdmitMember': payload = [keyBytes(action.candidateWallet), keyBytes(action.vouchedBy)]; break
    case 'ConfigurationModification': {
      if (!Number.isInteger(action.voteThreshold) || action.voteThreshold < 5001 || action.voteThreshold > 10_000) throw new Error('Vote threshold must be 5001–10000 basis points')
      if (action.cycleDurationSeconds <= 0n || action.memberObligationAmount <= 0n || [action.spenderLimitDeadlineCycles, action.withdrawalDeadlineCycles, action.configModificationDeadlineCycles].some(v => v <= 0n)) throw new Error('Configuration durations, obligation and deadlines must be positive')
      const threshold = Buffer.alloc(4); threshold.writeUInt32LE(action.voteThreshold, 0)
      payload = [threshold, u64(action.cycleDurationSeconds, true), u64(action.memberObligationAmount), u64(action.spenderLimitDeadlineCycles), u64(action.withdrawalDeadlineCycles), u64(action.configModificationDeadlineCycles), mode(action.spenderLimitExecutionMode), mode(action.withdrawalExecutionMode), mode(action.configModificationExecutionMode), u64(action.rebateRate), u64(action.rebateCap)]; break
    }
  }
  return Buffer.concat([Buffer.from([tag]), ...payload])
}
export function automationSpenderId(programId: string, inst: AutomationInstallation) {
  return PublicKey.findProgramAddressSync([
    Buffer.from('automation_spender'), keyBytes(inst.address),
    u64(inst.generation), u64(inst.approvedDeploymentSlot),
  ], new PublicKey(programId))[0].toBase58()
}

const instructions = {
  create_proposal_with_terms: [205,38,28,16,206,5,86,230],
  spend_automation: [127,151,63,101,47,48,208,209],
  create_proposal: [132,116,68,174,216,160,198,22], vote: [227,110,155,23,136,126,172,25], finalize_proposal: [23,68,51,167,109,173,187,164],
  execute_install_automation: [58,170,252,189,225,158,78,191],
  execute_configure_automation: [21,160,167,29,169,229,208,184],
  execute_invoke_automation: [138,28,239,69,106,24,85,21],
  execute_uninstall_automation: [231,192,222,178,7,245,249,83],
  execute_configuration_modification: [66,178,39,67,26,209,95,182],
  execute_close_pool: [132,137,18,177,43,117,143,230], execute_evict_member: [144,68,112,101,164,17,169,56], execute_admit_member: [35,69,67,41,234,236,122,179], spend: [242,205,255,87,101,217,245,57],
  set_paused: [91,60,125,192,176,225,166,218], leave_pool: [249,99,213,170,247,191,36,115],
  claim_closure_refund: [120,125,179,67,97,10,114,162], claim_eviction_refund: [180,129,161,32,31,26,53,74],
}
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const ASSOCIATED_TOKEN_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
export function deriveAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(tokenProgram).toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM)[0]
}
export type GovernanceOperation =
  | { kind: 'spend'; request: string }
  | { kind: 'create'; action: ProposalAction; policy?: Proposal['terms']['policy'] }
  | { kind: 'vote'; proposal: Proposal; approve: boolean }
  | { kind: 'finalize'; proposal: Proposal }
  | { kind: 'execute'; proposal: Proposal; invokeProviderHook?: boolean }
  | { kind: 'set_paused'; paused: boolean }
  | { kind: 'leave_pool' }
  | { kind: 'claim_closure_refund' }
  | { kind: 'claim_eviction_refund' }
export function buildGovernanceTransaction(programId: string, wallet: string, snapshot: GovernanceSnapshot, operation: GovernanceOperation): Transaction {
  const program = new PublicKey(programId), pool = snapshot.pool, signer = new PublicKey(wallet)
  const legacy = operation.kind === 'execute' && operation.proposal.action.kind === 'ClosePool'
  if (!legacy && (pool.metrics.scanningWithdrawals || pool.metrics.rolloverCursor || snapshot.progress?.active)) {
    throw new Error('Finish cycle rollover before signing another action')
  }
  if (!legacy && !pool.metrics.isClosing && pool.metrics.ballot.winningDeadline > 0n && snapshot.now >= pool.metrics.ballot.winningDeadline) {
    throw new Error('Closure has priority over ordinary pool actions')
  }
  const pda = (seed: string, ...parts: Buffer[]) => PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program)[0].toBase58()
  const member = pda('member', keyBytes(pool.address), signer.toBuffer()), global = pda('global'), sys = SystemProgram.programId.toBase58()
  const own = snapshot.members.find(m => m.address === member)
  const account = (address: string, writable = false, isSigner = false): AccountMeta => ({ pubkey: new PublicKey(address), isWritable: writable, isSigner })
  const optional = (address: string | null, writable = false) => account(address ?? programId, writable && address !== null)
  let name: keyof typeof instructions, keys: AccountMeta[], data: Buffer = Buffer.alloc(0)
  const implProgramData = (impl: string) => snapshot.programDataByProgram && impl in snapshot.programDataByProgram
    ? snapshot.programDataByProgram[impl] : deriveProgramDataAddress(new PublicKey(impl)).toBase58()
  const automationAccounts = (spender: string) => {
    const inst = snapshot.installations?.find(i => automationSpenderId(programId, i) === spender)
    if (!inst) return null
    if (inst.status !== 'Active') throw new Error('Automation installation is inactive')
    const impl = inst.implementationProgram
    return [account(inst.address), account(impl), optional(implProgramData(impl))]
  }
  const cycleFor = (spender: string) => account(pda('cycle', keyBytes(pool.address), keyBytes(spender), u64(pool.currentCycle)), true)
  const withdrawal = (address: string) => {
    const request = snapshot.withdrawals.find(r => r.address === address)
    if (!request || request.status !== 'Pending' || request.requiresProposal) {
      throw new Error('Withdrawal is not pending a capped spend')
    }
    if (request.pool !== pool.address || pool.metrics.isLocked || pool.metrics.isClosing || !isGovernanceCycleCurrent(pool, snapshot.now)) {
      throw new Error('Capped spending requires an unlocked, current pool')
    }
    if (!own || own.status !== 'Active' || !own.isFunded || own.fundedCycle !== pool.currentCycle || own.depositedTotal < pool.memberObligationAmountAtomic) throw new Error('A funded active pool member must execute withdrawals')
    const restriction = spendRestriction(snapshot, request, own)
    if (restriction) throw new Error(restriction)
    const automation = automationAccounts(request.requester)
    if ((automation?.[0].pubkey.toBase58() ?? null) !== request.installation) throw new Error('Withdrawal installation changed')
    return {
      name: automation ? 'spend_automation' as const : 'spend' as const,
      keys: [
        account(wallet, false, true), account(global), account(pool.address, true), account(request.address, true), account(member),
        ...(automation ?? [account(request.requester, true)]), cycleFor(request.requester),
        account(pool.vault, true), account(request.recipient, true), account(tokenProgram), optional(null, true),
      ],
    }
  }
  if (operation.kind === 'spend') {
    const spend = withdrawal(operation.request)
    name = spend.name
    keys = spend.keys
  } else if (operation.kind === 'create') {
    encodeAction(operation.action)
    const action = operation.action
    if (action.kind === 'ClosePool') throw new Error('Open an independent closure ballot instead')
    if (action.kind === 'ApproveWithdrawal') {
      const request = snapshot.withdrawals.find(r => r.address === action.request)
      if (!request?.requiresProposal || request.pool !== pool.address || request.status !== 'Pending' || request.retryProposal !== null) {
        throw new Error('Select a pending one-time request without an automatic replacement vote')
      }
    }
    if (action.kind === 'EvictMember' && (action.member === member || action.member === wallet)) throw new Error('You cannot propose your own eviction')
    if (action.kind === 'AdmitMember') {
      if (metrics(pool).admissionMode === 'Open') throw new Error('Open pools do not admit members through proposals')
      if (action.vouchedBy !== wallet) throw new Error('The proposer must vouch using their own wallet address')
      if (action.candidateWallet === wallet || action.candidateWallet === SystemProgram.programId.toBase58()) throw new Error('Candidate must be a nonzero wallet different from the proposer')
      if (pool.memberCount >= pool.memberCap) throw new Error('Pool member capacity reached')
    }
    const power = votingPower(pool, own, operation.action, true)
    if (!power.eligible) throw new Error(power.reason)
    if (!isGovernanceCycleCurrent(pool, snapshot.now)) throw new Error('Roll the overdue cycle before creating proposals')
    name = 'create_proposal'; data = encodeAction(operation.action)
    keys = [account(wallet,true,true), account(pool.address,true), account(member), account(pda('proposal',keyBytes(pool.address),u64(pool.nextProposalId)),true), account(sys)]
    if (operation.policy) {
      name = 'create_proposal_with_terms'
      data = Buffer.concat([data, encodePolicy(pool, action, operation.policy)])
    }
    if (action.kind === 'EvictMember') keys.push(account(action.member))
    if (action.kind === 'ApproveWithdrawal') keys.push(account(action.request))
    if (action.kind === 'AdmitMember') keys.push(account(pda('member', keyBytes(pool.address), keyBytes(action.candidateWallet))))
    if (action.kind === 'SetSpenderLimit') {
      const automation = automationAccounts(action.member)
      keys.push(automation?.[0] ?? account(action.member))
    }
    if (action.kind === 'InstallAutomation' || action.kind === 'ConfigureAutomation' || action.kind === 'InvokeAutomation') {
      const specAddr = deriveProposalSpecPda(program, new PublicKey(pool.address), hex32Bytes(action.specHashHex)).toBase58()
      keys.push(account(action.installation), account(specAddr))
    }
    if (action.kind === 'UninstallAutomation') keys.push(account(action.installation))
  } else if (operation.kind === 'set_paused') {
    if (typeof operation.paused !== 'boolean') throw new Error('Paused flag must be a boolean')
    if (!own) throw new Error('You are not a member of this pool')
    if (own.status !== 'Active') throw new Error('Only active members can update rollover pause status')
    name = 'set_paused'
    data = Buffer.from([operation.paused ? 1 : 0])
    keys = [account(wallet, false, true), account(own.address, true), account(pool.address)]
  } else if (operation.kind === 'leave_pool') {
    if (!own) throw new Error('You are not a member of this pool')
    if (own.status !== 'Active') throw new Error('Only active members can leave the pool')
    if (metrics(pool).isClosing) throw new Error('Cannot leave a pool that is already closing')
    name = 'leave_pool'
    const prev = snapshot.members.find(m => m.nextMember === own.address)
    const mintPubkey = new PublicKey(snapshot.usdcMint ?? pool.vault)
    const userUsdc = deriveAta(signer, mintPubkey)
    keys = [account(wallet, true, true), account(global), account(pool.address, true), account(own.address, true), optional(prev?.address ?? null, true), account(userUsdc.toBase58(), true), account(pool.vault, true), account(tokenProgram)]
  } else if (operation.kind === 'claim_closure_refund') {
    if (!own) throw new Error('You are not a member of this pool')
    if (!metrics(pool).isClosing) throw new Error('Pool is not closing')
    if (own.status === 'Evicted') throw new Error('Evicted members can only claim escrowed surplus')
    if (own.closureClaimed) throw new Error('Closure refund has already been claimed')
    name = 'claim_closure_refund'
    const mintPubkey = new PublicKey(snapshot.usdcMint ?? pool.vault)
    const userUsdc = deriveAta(signer, mintPubkey)
    keys = [account(wallet, true, true), account(global), account(pool.address, true), account(own.address, true), account(pool.vault, true), account(userUsdc.toBase58(), true), account(tokenProgram), account(pda('control', keyBytes(pool.address)))]
  } else if (operation.kind === 'claim_eviction_refund') {
    if (!own) throw new Error('You are not a member of this pool')
    if (own.status !== 'Evicted') throw new Error('Only evicted members can claim eviction refunds')
    if (own.claimableSurplusEscrow <= 0n) throw new Error('No escrowed surplus available to claim')
    name = 'claim_eviction_refund'
    const mintPubkey = new PublicKey(snapshot.usdcMint ?? pool.vault)
    const userUsdc = deriveAta(signer, mintPubkey)
    keys = [account(wallet, true, true), account(global), account(pool.address, true), account(own.address, true), account(pool.vault, true), account(userUsdc.toBase58(), true), account(tokenProgram), account(pda('control', keyBytes(pool.address)))]
  } else {
    const p = operation.proposal
    const eligibility = proposalEligibility(pool, p, snapshot.now, snapshot.cycleElectorates?.[p.deadlineCycle.toString()])
    if (operation.kind === 'vote') {
      if (typeof operation.approve !== 'boolean') throw new Error('Vote approval must be a boolean')
      if (operation.approve && p.action.kind === 'ApproveWithdrawal' && !withdrawalIntent(snapshot, p)) {
        throw new Error('Cannot verify withdrawal amount, token account and mint. Refresh before approving.')
      }
      const power = votingPower(pool, own, p.action)
      if (!power.eligible) throw new Error(power.reason)
      if (!eligibility.canVote) throw new Error('Proposal is outside its voting window or the cycle requires rollover')
      if (snapshot.receipts.some(r => r.proposal === p.address && r.voter === member && (r.approve === undefined || r.approve === operation.approve))) throw new Error('You have already voted on this proposal')
      name = 'vote'; data = Buffer.from([+operation.approve])
      keys = [account(wallet,true,true),account(pool.address),account(p.address,true),account(member,true),account(pda('vote',keyBytes(p.address),keyBytes(member)),true),account(sys)]
    } else if (operation.kind === 'finalize') {
      if (!eligibility.canFinalize) throw new Error('Proposal cannot be finalized yet')
      name = 'finalize_proposal'; keys = [account(pool.address,true),account(p.address,true)]
      if (p.action.kind === 'ConfigureAutomation' || p.action.kind === 'InvokeAutomation' || p.action.kind === 'UninstallAutomation') {
        keys.push(account(p.action.installation, p.proposer === p.action.installation))
      }
      if (pool.currentCycle > p.deadlineCycle) {
        keys.push(account(deriveCycleElectoratePda(program, new PublicKey(pool.address), p.deadlineCycle).toBase58()))
      }
    } else {
      if (p.action.kind === 'ApproveWithdrawal') throw new Error('Approved withdrawals settle only at rollover')
      if (isBudgetProposal(p)) throw new Error('Budget changes execute only at rollover')
      if (!eligibility.canExecute) throw new Error('Proposal is not executable or its timelock/cycle delay has not elapsed')
      const a = p.action
      const findInst = (addr: string) => {
        const inst = snapshot.installations?.find(i => i.address === addr)
        if (!inst) throw new Error('Automation installation missing from snapshot; refresh pool state')
        return inst
      }
      switch (a.kind) {
        case 'SetSpenderLimit': throw new Error('Budget changes execute only at rollover')
        case 'ConfigurationModification': name = 'execute_configuration_modification'; keys = [account(wallet,true,true),account(pool.address,true),account(p.address,true)]; break
        case 'ClosePool': name = 'execute_close_pool'; keys = [account(wallet,false,true),account(global),account(pool.address,true),account(p.address,true),account(pda('control',keyBytes(pool.address)),true),account(pool.vault,true)]; break
        case 'InstallAutomation':
        case 'ConfigureAutomation': {
          const inst = findInst(a.installation)
          const specAddr = deriveProposalSpecPda(program, new PublicKey(pool.address), hex32Bytes(a.specHashHex)).toBase58()
          const dispatch = deriveDispatchAuthorityPda(program, new PublicKey(inst.address)).toBase58()
          name = a.kind === 'InstallAutomation' ? 'execute_install_automation' : 'execute_configure_automation'
          keys = [
            account(wallet,true,true),
            account(pool.address),
            account(p.address,true),
            account(inst.address,true),
            account(specAddr),
            account(inst.parentDeployer,true),
            account(inst.deployerProgram),
            account(inst.implementationProgram),
            optional(implProgramData(inst.implementationProgram)),
            account(inst.instance,true),
            account(dispatch),
          ]
          break
        }
        case 'InvokeAutomation': {
          const inst = findInst(a.installation)
          const specAddr = deriveProposalSpecPda(program, new PublicKey(pool.address), hex32Bytes(a.specHashHex)).toBase58()
          const dispatch = deriveDispatchAuthorityPda(program, new PublicKey(inst.address)).toBase58()
          const spec = snapshot.automationSpecs?.[a.specHashHex]
          if (!spec) throw new Error('Automation proposal spec missing from snapshot; refresh pool state')
          name = 'execute_invoke_automation'
          keys = [
            account(wallet,true,true),
            account(global),
            account(pool.address),
            account(p.address,true),
            account(inst.address,true),
            account(specAddr),
            account(inst.implementationProgram),
            optional(implProgramData(inst.implementationProgram)),
            account(dispatch),
          ]
          const extraRoles = new Map<string, boolean>()
          for (const call of spec.spec.calls) {
            for (const role of call.accounts) {
              extraRoles.set(role.pubkey, Boolean(extraRoles.get(role.pubkey) || role.isWritable))
            }
          }
          for (const [pubkey, writable] of extraRoles) keys.push(account(pubkey, writable))
          break
        }
        case 'UninstallAutomation': {
          const inst = snapshot.installations?.find(i => i.address === a.installation)
          const dispatch = deriveDispatchAuthorityPda(program, new PublicKey(a.installation)).toBase58()
          if (inst && p.actionBinding && inst.originatingProposal !== p.actionBinding) {
            throw new Error('This uninstall vote belongs to an earlier installation.')
          }
          const invokeHook = operation.invokeProviderHook ?? Boolean(inst)
          if (invokeHook && !inst) throw new Error('Automation installation missing from snapshot; refresh pool state')
          name = 'execute_uninstall_automation'
          data = Buffer.from([invokeHook ? 1 : 0])
          keys = [
            account(wallet,true,true),
            account(pool.address),
            account(p.address,true),
            account(a.installation,true),
            optional(invokeHook && inst ? inst.parentDeployer : null, true),
            optional(invokeHook && inst ? inst.deployerProgram : null),
            optional(invokeHook && inst ? inst.implementationProgram : null),
            optional(invokeHook && inst ? inst.instance : null, true),
            account(dispatch),
          ]
          break
        }
        case 'AdmitMember': {
          const inviter = snapshot.members.find(m => m.wallet === a.vouchedBy)
          if (!inviter || inviter.status !== 'Active') throw new Error('Inviter is not an active pool member')
          name = 'execute_admit_member'; keys = [account(wallet,true,true),account(global),account(pool.address,true),account(p.address,true),account(inviter.address,true),account(pda('member',keyBytes(pool.address),keyBytes(a.candidateWallet)),true),account(sys)]; break
        }
        case 'EvictMember': {
          const target = snapshot.members.find(m => m.address === a.member)
          if (!target || target.status !== 'Active') throw new Error('Eviction target is not an active member')
          const prev = snapshot.members.find(m => m.nextMember === a.member)
          if (metrics(pool).headMember !== a.member && !prev) throw new Error('Eviction predecessor missing; refresh pool state')
          name = 'execute_evict_member'; keys = [account(wallet,false,true),account(global),account(pool.address,true),account(p.address,true),account(a.member,true),optional(prev?.address ?? null, true),account(pool.vault,true),optional(null),account(tokenProgram)]; break
        }
      }
    }
    if (operation.kind === 'execute') {
      const proof = standaloneProof(snapshot, p)
      if (typeof proof === 'string') throw new Error(proof)
      keys.push(...proof.map(address => account(address)))
    }
  }
  return new Transaction().add(new TransactionInstruction({ programId: program, keys, data: Buffer.concat([Buffer.from(instructions[name]),data]) }))
}

function encodePolicy(pool: OnChainPool, action: ProposalAction, policy: Proposal['terms']['policy']) {
  const option = (value: number | null) => {
    if (value === null) return Buffer.from([0])
    if (!Number.isInteger(value) || value < 1 || value > 366) throw new Error('Execution policy cycles must be 1–366')
    return Buffer.from([1, value & 255, value >> 8])
  }
  if (typeof policy.blocking !== 'boolean') throw new Error('Blocking must be a boolean')
  if (policy.blocking && (action.kind !== 'ConfigurationModification' || policy.deferCycles !== null ||
      action.memberObligationAmount !== pool.memberObligationAmountAtomic || action.rebateRate !== pool.metrics.rebateRate ||
      action.rebateCap !== pool.metrics.rebateCap)) throw new Error('Only nonfinancial configuration can block, without deferral')
  return Buffer.concat([Buffer.from([+policy.blocking]), option(policy.deferCycles), option(policy.reproposeAfter)])
}

export function spendRestriction(snapshot: GovernanceSnapshot, request: Withdrawal, own?: VotingMember) {
  const { pool, now } = snapshot
  const m = pool.metrics
  if (m.isClosing || m.isLocked || !isGovernanceCycleCurrent(pool, now)) return 'Capped spending requires an unlocked, current pool'
  const funded = (member?: VotingMember) => member?.status === 'Active' && member.isFunded && member.fundedCycle === pool.currentCycle && member.depositedTotal >= pool.memberObligationAmountAtomic
  if (!funded(own)) return 'A funded active pool member must execute withdrawals'
  if (!request.installation && !funded(snapshot.members.find(v => v.address === request.requester))) return 'Requester is no longer funded'
  const limit = snapshot.limits?.find(l => l.member === request.requester && l.pool === pool.address && l.cycle === pool.currentCycle)
  if (!limit || limit.cap - limit.spent < request.amount) return 'Insufficient remaining limit for this cycle'
  if (pool.vaultBalanceAtomic - m.totalNonConferredCapital - m.withdrawalReserve < request.amount ||
      m.totalConferredCapital - m.withdrawalReserve < request.amount) return 'This spend would consume protected reserves'
  return null
}

export function standaloneProof(snapshot: GovernanceSnapshot, p: Proposal): string | string[] {
  const a = p.action
  if (isBudgetProposal(p)) return 'Budget changes execute only at rollover'
  if (a.kind === 'ClosePool' || a.kind === 'InvokeAutomation') return []
  const { firstUnresolved, editVersions } = snapshot.pool.metrics
  if (a.kind === 'ConfigurationModification' && editVersions.some((v, i) => (p.terms.configMask & (1 << i)) && v > p.terms.baseCycle)) {
    return 'A configuration field changed since this vote'
  }
  const earlier = snapshot.proposals.filter(v => v.id >= firstUnresolved && v.id < p.id).sort((x, y) => x.id < y.id ? -1 : 1)
  if (BigInt(earlier.length) !== p.id - firstUnresolved || earlier.some((v, i) => v.id !== firstUnresolved + BigInt(i))) {
    return 'Incomplete earlier proposal history. Wait for rollover.'
  }
  for (const other of earlier) {
    if (!['Queued', 'Open', 'Executable'].includes(other.state)) continue
    const b = other.action
    if ((a.kind === 'ConfigurationModification' && (p.terms.configMask & other.terms.configMask)) ||
        (a.kind === 'EvictMember' && b.kind === a.kind && a.member === b.member) ||
        (a.kind === 'AdmitMember' && b.kind === a.kind && a.candidateWallet === b.candidateWallet) ||
        ('installation' in a && 'installation' in b && b.kind !== 'InvokeAutomation' && a.installation === b.installation)) {
      return `Resolve earlier proposal #${other.id} first`
    }
  }
  return earlier.map(v => v.address)
}
