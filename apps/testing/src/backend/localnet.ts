import { publishedMembers } from '../../../shared/member-images.ts'
import { rolloverOperator } from '../../../shared/rollover-operator.ts'
import { runRollover, rolloverProgressAddress } from '../../../shared/rollover-inventory.ts'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token'
import { Connection, Keypair, LAMPORTS_PER_SOL, PACKET_DATA_SIZE, PublicKey } from '@solana/web3.js'
import { prepareClosureClaims } from '../../../shared/closure-claims.ts'
type ExecutionMode = 'on_deadline' | 'threshold_met'

export function parseExecutionMode(mode: any): ExecutionMode {
  if (!mode) return 'on_deadline'
  if (typeof mode === 'string') {
    return mode === 'threshold_met' || mode === 'ThresholdMet' ? 'threshold_met' : 'on_deadline'
  }
  if (mode.thresholdMet) return 'threshold_met'
  return 'on_deadline'
}

export function toExecutionModeArg(mode?: string): { onDeadline: {} } | { thresholdMet: {} } {
  if (mode === 'threshold_met' || mode === 'ThresholdMet') {
    return { thresholdMet: {} }
  }
  return { onDeadline: {} }
}

export const DEFAULT_CHUNK_SIZE = 20

export interface PoolTiming {
  currentCycle: BN
  cycleDurationSeconds: BN
  cycleStartedAt: BN
  nextStart: BN
  isResuming: boolean
}

export function getPoolTiming(pool: any): PoolTiming {
  if (!pool) {
    throw new Error('Pool object is required to evaluate cycle timing')
  }

  const rawCycle = pool.currentCycle ?? pool.current_cycle
  if (rawCycle === undefined || rawCycle === null) {
    throw new Error('Pool missing currentCycle')
  }
  const currentCycle = new BN(rawCycle.toString())

  const rawDuration = pool.cycleDurationSeconds ?? pool.cycle_duration_seconds ?? pool.cycleDuration ?? pool.cycle_duration
  if (rawDuration === undefined || rawDuration === null) {
    throw new Error('Pool missing cycleDurationSeconds / cycleDuration')
  }
  const duration = new BN(rawDuration.toString())
  if (duration.lten(0)) throw new Error('Cycle duration must be positive')
  // Match the program's recovery boundary for oversized legacy cycles.
  const cycleDurationSeconds = BN.min(duration, new BN(366 * 86400))

  const rawStart = pool.cycleStartedAt ?? pool.cycle_started_at ?? pool.startTime ?? pool.start_time
  if (rawStart === undefined || rawStart === null) {
    throw new Error('Pool missing cycleStartedAt / startTime')
  }
  const cycleStartedAt = new BN(rawStart.toString())

  const cursor = pool.rolloverCursor ?? pool.rollover_cursor
  const isResuming = Boolean(pool.scanningWithdrawals || pool.scanning_withdrawals || cursor)

  // Next cycle boundary formula: cycleStartedAt + cycleDurationSeconds
  const nextStart = cycleStartedAt.add(cycleDurationSeconds)

  return {
    currentCycle,
    cycleDurationSeconds,
    cycleStartedAt,
    nextStart,
    isResuming,
  }
}

export function isSupermajorityAction(action: any): boolean {
  if (!action) return false
  if (typeof action === 'string') {
    return action === 'SetSpenderLimit' || action === 'set_spender_limit' ||
           action === 'ConfigurationModification' || action === 'configuration_modification' ||
           action === 'EvictMember' || action === 'evict_member' ||
           action === 'InstallAutomation' || action === 'install_automation'
  }
  return Boolean(action.setSpenderLimit || action.configurationModification || action.evictMember || action.installAutomation)
}

export function isMajorityAction(action: any): boolean {
  if (!action) return false
  if (typeof action === 'string') {
    return action === 'ClosePool' || action === 'close_pool' ||
           action === 'ApproveWithdrawal' || action === 'approve_withdrawal' ||
           action === 'AdmitMember' || action === 'admit_member' ||
           action === 'ConfigureAutomation' || action === 'configure_automation' ||
           action === 'InvokeAutomation' || action === 'invoke_automation' ||
           action === 'UninstallAutomation' || action === 'uninstall_automation'
  }
  return Boolean(action.closePool || action.approveWithdrawal || action.admitMember || action.configureAutomation || action.invokeAutomation || action.uninstallAutomation)
}

export function isClosePoolAction(action: any): boolean {
  if (!action) return false
  if (typeof action === 'string') {
    return action === 'ClosePool' || action === 'close_pool'
  }
  return Boolean(action.closePool)
}

export function isEvictAction(action: any): boolean {
  if (!action) return false
  if (typeof action === 'string') {
    return action === 'EvictMember' || action === 'evict_member'
  }
  return Boolean(action.evictMember)
}

export function isProposalStateActive(state: any): boolean {
  if (!state) return false
  if (typeof state === 'string') {
    const s = state.toLowerCase()
    return s === 'queued' || s === 'open'
  }
  return Boolean(state.queued || state.open)
}

function governanceVoterCount(pool: any): number {
  const votingMembers = Number(pool.votingMemberCount ?? pool.voting_member_count ?? 0)
  const maturationCycles = Number(pool.votingMaturationCycles ?? pool.voting_maturation_cycles ?? 0)
  return maturationCycles === 0 && votingMembers === 0
    ? Number(pool.fundedMemberCount ?? pool.funded_member_count ?? 0)
    : votingMembers
}

export function calculateRequiredVotes(pool: any, proposal: any): number {
  if (!pool) throw new Error('Pool object required to calculate required votes')
  if (!proposal) throw new Error('Proposal object required to calculate required votes')

  const rawThreshold = proposal.voteThreshold ?? proposal.vote_threshold ?? pool.voteThreshold ?? pool.vote_threshold
  if (rawThreshold === undefined || rawThreshold === null) {
    throw new Error('Missing voteThreshold on proposal and pool')
  }
  let thresholdBps = Number(rawThreshold)
  if (isNaN(thresholdBps) || thresholdBps < 100 || thresholdBps > 10000) {
    throw new Error(`Invalid voteThreshold: ${rawThreshold}. Must be between 100 and 10000 bps`)
  }

  const action = proposal.action
  if (!action) throw new Error('Proposal missing action')

  if (isSupermajorityAction(action)) {
    thresholdBps = Math.max(thresholdBps, 6667)
  } else if (isMajorityAction(action)) {
    thresholdBps = Math.max(thresholdBps, 5001)
  }

  if (proposal.terms?.tally) {
    const cast = proposal.yesVotes + proposal.noVotes
    const { available, turnoutBps } = proposal.terms.tally
    if (!Number.isSafeInteger(cast) || cast < 0 || !BN.isBN(available) || available.lt(new BN(cast)) ||
        !Number.isInteger(turnoutBps) || turnoutBps < 1 || turnoutBps > 10000) throw new Error('Invalid proposal tally')
    return Math.ceil(cast * thresholdBps / 10000)
  }

  const fundedMemberCount = Number(pool.fundedMemberCount ?? pool.funded_member_count ?? 0)
  const memberCount = Number(pool.memberCount ?? pool.member_count ?? 0)

  const baseVotingMembers = governanceVoterCount(pool)

  let activeMembers: number
  if (fundedMemberCount === 0 && isClosePoolAction(action)) {
    activeMembers = Math.max(memberCount, 1)
  } else if (isClosePoolAction(action)) {
    activeMembers = Math.max(fundedMemberCount, 1)
  } else if (isEvictAction(action)) {
    const targetIsVoter = Boolean(proposal.targetIsVoter ?? proposal.target_is_voter)
    if (targetIsVoter) {
      activeMembers = Math.max(Math.max(baseVotingMembers - 1, 0), 1)
    } else {
      activeMembers = Math.max(baseVotingMembers, 1)
    }
  } else {
    activeMembers = Math.max(baseVotingMembers, 1)
  }

  const deadlineCycle = Number(proposal.deadlineCycle ?? proposal.deadline_cycle ?? 0)
  const votingCycle = Number(proposal.votingCycle ?? proposal.voting_cycle ?? 0)
  const proposalCycles = Math.max(Math.max(deadlineCycle - votingCycle, 0) + 1, 1)

  const scaledActiveMembers = BigInt(activeMembers) * BigInt(proposalCycles)
  const requiredBig = (scaledActiveMembers * BigInt(thresholdBps) + 9999n) / 10000n
  return Math.max(Number(requiredBig), 1)
}

export function isProposalPassed(pool: any, proposal: any): boolean {
  const required = calculateRequiredVotes(pool, proposal)
  const hasElectorate = isClosePoolAction(proposal.action) || governanceVoterCount(pool) > 0
  const yesVotes = Number(proposal.yesVotes ?? proposal.yes_votes ?? 0)
  const noVotes = Number(proposal.noVotes ?? proposal.no_votes ?? 0)
  const tally = proposal.terms?.tally
  if (tally) {
    return !tally.nextMember && proposal.votingCycle.addn(tally.completed).eq(proposal.deadlineCycle.addn(1))
      && new BN(yesVotes + noVotes).muln(10000).gte(tally.available.muln(tally.turnoutBps))
      && yesVotes >= required && yesVotes > noVotes
  }
  return hasElectorate && yesVotes >= required && yesVotes > noVotes
}

export function shouldResolveProposal(pool: any, proposal: any, currentCycle: BN): boolean {
  if (!isProposalStateActive(proposal.state)) return false

  const isLocked = Boolean(pool.isLocked ?? pool.is_locked)
  if (isLocked && !isClosePoolAction(proposal.action)) {
    return false
  }

  const votingCycle = Number(proposal.votingCycle ?? proposal.voting_cycle ?? 0)
  const deadlineCycle = Number(proposal.deadlineCycle ?? proposal.deadline_cycle ?? 0)

  const isVotingActive = currentCycle.gte(new BN(votingCycle.toString()))
  if (!isVotingActive) return false

  const isDeadline = currentCycle.gte(new BN(deadlineCycle.toString()))
  if (proposal.terms?.tally) {
    const t = proposal.terms.tally
    return isDeadline && !t.nextMember && proposal.votingCycle.addn(t.completed).eq(proposal.deadlineCycle.addn(1))
  }
  const mode = parseExecutionMode(proposal.executionMode ?? proposal.execution_mode)
  const passed = isProposalPassed(pool, proposal)

  if (mode === 'threshold_met') {
    return passed || isDeadline
  }
  return isDeadline
}

function rolloverEndingCycle(timing: PoolTiming): BN {
  return timing.isResuming ? BN.max(timing.currentCycle.subn(1), new BN(0)) : timing.currentCycle
}

export function cycleElectorateAddress(programId: PublicKey, pool: PublicKey, cycle: BN): PublicKey {
  if (cycle.isNeg() || cycle.bitLength() > 64) throw new Error('Cycle must be an unsigned 64-bit integer')
  return PublicKey.findProgramAddressSync(
    [Buffer.from('cycle-electorate'), pool.toBuffer(), cycle.toArrayLike(Buffer, 'le', 8)],
    programId,
  )[0]
}

function finalizationAccounts(proposal: any): RolloverRemainingAccount[] {
  const action = proposal.action
  const governed = action.configureAutomation ?? action.invokeAutomation ?? action.uninstallAutomation
  const accounts: RolloverRemainingAccount[] = []
  if (governed) {
    accounts.push({ pubkey: governed.installation, isWritable: proposal.proposer.equals(governed.installation), isSigner: false })
  }
  const deadline = new BN(proposal.deadlineCycle.toString())
  accounts.push({ pubkey: cycleElectorateAddress(programId, proposal.pool, deadline), isWritable: false, isSigner: false })
  return accounts
}

export function traverseMemberChain(headOrCursor: any, poolMembers: any[]): any[] {
  if (!headOrCursor) return []
  if (!Array.isArray(poolMembers)) {
    throw new Error('poolMembers must be an array')
  }

  const memberMap = new Map<string, any>()
  for (const item of poolMembers) {
    if (!item?.publicKey) {
      throw new Error('poolMembers element missing publicKey')
    }
    const k = item.publicKey.toBase58 ? item.publicKey.toBase58() : new PublicKey(item.publicKey).toBase58()
    memberMap.set(k, item)
  }

  const chainMembers: any[] = []
  const visited = new Set<string>()
  let currentKey: any = headOrCursor

  while (currentKey) {
    const keyStr = typeof currentKey === 'string'
      ? currentKey
      : (currentKey.toBase58 ? currentKey.toBase58() : new PublicKey(currentKey).toBase58())

    if (visited.has(keyStr)) {
      throw new Error(`Cycle detected in member linked list at ${keyStr}`)
    }
    visited.add(keyStr)

    const memberItem = memberMap.get(keyStr)
    if (!memberItem) {
      throw new Error(`Member ${keyStr} in pointer chain was not found in pool members list`)
    }

    chainMembers.push(memberItem)
    const nextPtr = memberItem.account?.nextMember ?? memberItem.account?.next_member ?? null
    currentKey = nextPtr
  }

  return chainMembers
}

export interface RolloverRemainingAccount {
  pubkey: PublicKey
  isWritable: boolean
  isSigner: boolean
}

export interface RolloverPlan {
  remainingAccounts: RolloverRemainingAccount[]
  timing: PoolTiming
  endingCycle: BN
  chainMembers: any[]
  chunkMembers: any[]
  remainingMembersCount: number
  isComplete: boolean
  hasPredecessor: boolean
}

export interface RolloverPlanOptions {
  chunkSize?: number
  separateFeePayer?: boolean
  atomic?: boolean
}

export function buildRolloverRemainingAccounts(
  poolPubkey: PublicKey | string,
  poolAccount: any,
  poolMembers: any[],
  options?: RolloverPlanOptions
): RolloverPlan {
  if (!poolPubkey) throw new Error('poolPubkey is required')
  if (!poolAccount) throw new Error('poolAccount is required')

  const timing = getPoolTiming(poolAccount)
  const endingCycle = rolloverEndingCycle(timing)
  if (options?.atomic && timing.isResuming) {
    throw new Error('Cannot advance test cycles during a chunked rollover')
  }
  const cursor = poolAccount.rolloverCursor ?? poolAccount.rollover_cursor
  const head = poolAccount.headMember ?? poolAccount.head_member
  const chainMembers = traverseMemberChain(cursor ?? head, poolMembers)

  // Include the control PDA, 26-byte checkpoint, electorate, progress, vault and System Program. A distinct
  // fee payer adds a key and signature. Test advances add an eight-byte count.
  const fixedBytes = (options?.separateFeePayer === false ? 402 : 498) + (options?.atomic ? 8 : 0)
  const accountLimit = Math.floor((PACKET_DATA_SIZE - fixedBytes) / 33)
  const rawChunkSize = options?.chunkSize ?? (options?.atomic ? accountLimit : DEFAULT_CHUNK_SIZE)
  const chunkSize = Number(rawChunkSize)
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid chunkSize: ${rawChunkSize}. Must be a positive integer`)
  }

  const remainingAccounts: RolloverRemainingAccount[] = []

  // Predecessor at head of chunk if resuming and rolloverPrevMember is set (SEC-10)
  if (timing.isResuming) {
    const prevMember = poolAccount.rolloverPrevMember ?? poolAccount.rollover_prev_member
    if (prevMember) {
      remainingAccounts.push({ pubkey: new PublicKey(prevMember), isWritable: true, isSigner: false })
    }
  }

  const predecessorCount = remainingAccounts.length
  const memberCount = Math.min(chainMembers.length, chunkSize, accountLimit - predecessorCount)
  const chunkMembers = chainMembers.slice(0, memberCount)
  for (const member of chunkMembers) {
    remainingAccounts.push({ pubkey: new PublicKey(member.publicKey), isWritable: true, isSigner: false })
  }

  const remainingMembersCount = chainMembers.length - chunkMembers.length
  if (options?.atomic && remainingMembersCount > 0) {
    throw new Error('Test cycle advance must fit all members in one transaction')
  }

  return {
    remainingAccounts,
    timing,
    endingCycle,
    chainMembers,
    chunkMembers,
    remainingMembersCount,
    isComplete: remainingMembersCount === 0,
    hasPredecessor: predecessorCount > 0,
  }
}

const fixtureValidator = 'http://127.0.0.1:8899'

export function fixtureRpcUrl(url = fixtureValidator) {
  if (![fixtureValidator, fixtureValidator + '/', 'http://localhost:8899', 'http://localhost:8899/'].includes(url)) {
    throw new Error('Localnet fixtures require the validator at ' + fixtureValidator)
  }
  return fixtureValidator
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const rpcUrl = fixtureRpcUrl(process.env.VITE_SOLANA_RPC ?? process.env.COMFI_LOCALNET_RPC)
const programId = new PublicKey('3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP')
const localnetDirectory = resolve(process.env.COMFI_LOCALNET_STATE_DIR ?? resolve(root, '.localnet'))
const usdcDecimals = 6
const oneUsdc = 10n ** BigInt(usdcDecimals)

const connection = new Connection(rpcUrl, {
  commitment: 'confirmed',
  fetch: (url, options) => fetch(url, { ...options, redirect: 'error' }),
})

async function readJsonFile(path: string): Promise<any> {
  const content = await readFile(path, 'utf8')
  return JSON.parse(content)
}

async function loadKeypair(name: string, fallbackSeed?: Uint8Array): Promise<Keypair> {
  const path = resolve(localnetDirectory, `${name}.json`)
  try {
    const raw = await readJsonFile(path)
    return Keypair.fromSecretKey(Uint8Array.from(raw))
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err
    const next = fallbackSeed ? Keypair.fromSeed(fallbackSeed) : Keypair.generate()
    await mkdir(localnetDirectory, { recursive: true })
    await writeFile(path, JSON.stringify(Array.from(next.secretKey)), 'utf8')
    return next
  }
}

export async function getLocalWallets(): Promise<{
  administrator: Keypair
  creator: Keypair
  member2: Keypair
}> {
  const administrator = await loadKeypair('administrator')
  const creator = await loadKeypair('creator', Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 7)).secretKey.slice(0, 32))
  const member2 = await loadKeypair('member2', Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 42)).secretKey.slice(0, 32))
  return { administrator, creator, member2 }
}

async function getProgram(): Promise<any> {
  const idlPath = resolve(root, 'target/idl/comfi.json')
  const idl = await readJsonFile(idlPath)
  const wallets = await getLocalWallets()
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(wallets.administrator), { commitment: 'confirmed' })
  return new anchor.Program(idl, provider)
}

// Publication earns a rebate. Its transfer has an independent receipt.
export async function crankBoundary(
  program: Awaited<ReturnType<typeof getProgram>>, pool: PublicKey, cranker: Keypair,
  initial: {
    currentCycle: BN, nextProposalId: BN, vault: PublicKey, scanningWithdrawals: boolean,
    rolloverCursor: PublicKey | null, headMember: PublicKey | null,
  },
  options: { chunkSize?: number, allChunks?: boolean, testing?: boolean, connection?: Connection, maxBatches?: number } = {},
) {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('Invalid chunkSize: must be a positive integer')
  const progress = rolloverProgressAddress(program.programId, pool)
  const feePayer: PublicKey = program.provider?.publicKey ?? cranker.publicKey
  const rpc = options.connection
  const initialBalance = await rpc?.getBalance(cranker.publicKey, 'confirmed')
  const op = rolloverOperator(program, pool, cranker)
  const { p, c, schedule } = await op.snapshot()
  if (!p.currentCycle.eq(initial.currentCycle)) throw new Error('Pool advanced before rollover. Refresh the checkpoint.')
  if (schedule.sealed) throw new Error('Pool is already closing')
  if (schedule.recoveryDue || (schedule.won && !schedule.owed)) {
    const outcome = schedule.recoveryDue ? await op.recover() : await op.ballotAction('finalize')
    return { ...outcome, pool: pool.toBase58(), published: false, sealed: true, recovered: schedule.recoveryDue }
  }
  const run = await runRollover(program, pool, initial, cranker, { ...options, chunkSize })
  const { txs, inventoryTxs } = run
  const lastTx = txs.at(-1) ?? inventoryTxs.at(-1)
  const result = await program.account.rolloverProgress.fetch(progress, 'confirmed')
  const netLamports = rpc && initialBalance !== undefined
    ? await rpc.getBalance(cranker.publicKey, 'confirmed') - initialBalance : null
  let fees: number | null = rpc ? 0 : null
  if (rpc) {
    for (const signature of [...txs, ...inventoryTxs]) {
      const record = await rpc.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
      if (!record?.meta) { fees = null; break }
      fees = (fees ?? 0) + record.meta.fee
    }
  }
  const complete = run.published && Boolean(result.phase.completed)
  const rentLamports = netLamports === null || (feePayer.equals(cranker.publicKey) && fees === null)
    ? null : -netLamports - (feePayer.equals(cranker.publicKey) ? fees! : 0)
  const estimate = complete ? undefined : result
  const earned = complete ? await program.account.rebate.fetchNullable(PublicKey.findProgramAddressSync(
    [Buffer.from('rebate'), pool.toBuffer(), (c.owner.rollover ? c.transition : c.transition.addn(1)).toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0], 'confirmed') : null
  if (earned && !earned.cycle.eq(initial.currentCycle)) throw new Error('Unexpected rebate cycle')
  const costs = {
    solPayer: feePayer.toBase58(), rentPayer: cranker.publicKey.toBase58(), feeLamports: fees, rentLamports,
    endingCycle: result.endingCycle?.toString(), completedOperations: (complete ? result.lastCompletedOperations : result.pendingOperations)?.toString(),
    rate: result.rebateRate?.toString(), cap: result.rebateCap?.toString(),
    plannedOperations: estimate?.plannedOperations?.toString() ?? null,
    estimatedRebate: estimate?.plannedOperations == null ? null : estimate.reservedRebate.toString(),
    earnedRebate: complete ? earned?.amount.toString() ?? '0' : null,
    rebateRecipient: earned?.cranker.toBase58() ?? null,
    confirmedRebate: complete ? result.lastRebatePaid?.toString() : null,
  }
  return { ...run, tx: lastTx, chunksRolled: txs.length, pool: pool.toBase58(), netLamports, costs }
}

async function earlierProposals(proposal: any) {
  if (proposal.terms.group.budget) throw new Error('Budget changes require collective acceptance at rollover')
  const info = await connection.getAccountInfo(proposal.pool, 'confirmed')
  if (!info?.owner.equals(programId) || ![825, 905].includes(info.data.length)) throw new Error('Missing pool edit history')
  const first = info.data.readBigUInt64LE(info.data.length - 8)
  const count = BigInt(proposal.id.toString()) - first
  if (count < 0n || count > 18n) throw new Error('Proposal requires ordered rollover execution')
  return Array.from({ length: Number(count) }, (_, i) => ({
    pubkey: PublicKey.findProgramAddressSync([Buffer.from('proposal'), proposal.pool.toBuffer(),
      new BN(String(first + BigInt(i))).toArrayLike(Buffer, 'le', 8)], programId)[0],
    isWritable: false, isSigner: false,
  }))
}

export async function executeAction(action: string, payload: any): Promise<any> {
  const wallets = await getLocalWallets()
  const [globalPda] = PublicKey.findProgramAddressSync([Buffer.from('global')], programId)

  switch (action) {
    case 'initialize_global': {
      const program = await getProgram()
      let globalAccount = await program.account.globalConfig.fetchNullable(globalPda)
      if (globalAccount) {
        throw new Error('GlobalConfig has already been initialized.')
      }

      // Ensure administrator has SOL
      const adminBal = await connection.getBalance(wallets.administrator.publicKey)
      if (adminBal < LAMPORTS_PER_SOL) {
        const sig = await connection.requestAirdrop(wallets.administrator.publicKey, 2 * LAMPORTS_PER_SOL)
        await connection.confirmTransaction(sig, 'confirmed')
      }

      const mint = await createMint(connection, wallets.administrator, wallets.administrator.publicKey, null, usdcDecimals)
      const treasury = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, wallets.administrator.publicKey)

      const bpfLoaderUpgradeable = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
      const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], bpfLoaderUpgradeable)

      const tx = await program.methods
        .initializeGlobalConfig()
        .accounts({
          administrator: wallets.administrator.publicKey,
          usdcMint: mint,
          treasuryUsdc: treasury.address,
          global: globalPda,
          programData,
        })
        .signers([wallets.administrator])
        .rpc()

      return { tx, global: globalPda.toBase58(), mint: mint.toBase58(), treasury: treasury.address.toBase58() }
    }

    case 'toggle_pause_new_pools': {
      const program = await getProgram()
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const currentPaused = Boolean(globalAccount.pausedNewPools)
      const nextPaused = payload.paused ?? !currentPaused

      const tx = await program.methods
        .pauseNewPoolCreation(nextPaused)
        .accounts({
          administrator: wallets.administrator.publicKey,
          global: globalPda,
        })
        .signers([wallets.administrator])
        .rpc()

      return { tx, paused: nextPaused }
    }

    case 'fund_wallet': {
      const { walletName, solAmount = 2, usdcAmount = 500 } = payload
      if (!walletName || !wallets[walletName as keyof typeof wallets]) {
        throw new Error(`Invalid wallet name: ${walletName}`)
      }
      const targetWallet = wallets[walletName as keyof typeof wallets]
      const program = await getProgram()
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      // Airdrop SOL
      if (solAmount > 0) {
        const sig = await connection.requestAirdrop(targetWallet.publicKey, solAmount * LAMPORTS_PER_SOL)
        await connection.confirmTransaction(sig, 'confirmed')
      }

      // Mint USDC
      let ataAddress = ''
      if (usdcAmount > 0) {
        const ata = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, targetWallet.publicKey)
        ataAddress = ata.address.toBase58()
        const amountAtomic = BigInt(Math.floor(usdcAmount * 1e6))
        await mintTo(connection, wallets.administrator, mint, ata.address, wallets.administrator, amountAtomic)
      }

      return { wallet: targetWallet.publicKey.toBase58(), solAmount, usdcAmount, ataAddress }
    }

    case 'create_pool': {
      const {
        memberCap = 24,
        minimumDeposit = 10,
        memberObligationAmount = payload.memberObligationAmount ?? minimumDeposit ?? 10,
        initialDeposit = 100,
        enrollmentFee = 1,
        voteThreshold = 5001,
        votingPeriodSeconds = 604800,
        timelockSeconds = 86400,
        cycleDurationSeconds = 2592000,
      } = payload

      const program = await getProgram()
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint
      const treasuryUsdc = globalAccount.treasuryUsdc
      const nextPoolId = new BN(globalAccount.nextPoolId.toString())

      const [poolPda] = PublicKey.findProgramAddressSync([Buffer.from('pool'), nextPoolId.toArrayLike(Buffer, 'le', 8)], programId)
      const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
      const associatedTokenProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
      const [vaultPda] = PublicKey.findProgramAddressSync([poolPda.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], associatedTokenProgram)
      const [creatorMemberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPda.toBuffer(), wallets.creator.publicKey.toBuffer()], programId)

      // Ensure creator has SOL and USDC
      const creatorBal = await connection.getBalance(wallets.creator.publicKey)
      if (creatorBal < LAMPORTS_PER_SOL) {
        const sig = await connection.requestAirdrop(wallets.creator.publicKey, 2 * LAMPORTS_PER_SOL)
        await connection.confirmTransaction(sig, 'confirmed')
      }
      const creatorUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, wallets.creator.publicKey)
      const creatorUsdcBal = await getAccount(connection, creatorUsdcAta.address)
      const neededAtomic = BigInt(Math.floor((initialDeposit + enrollmentFee) * 1e6))
      if (creatorUsdcBal.amount < neededAtomic) {
        await mintTo(connection, wallets.administrator, mint, creatorUsdcAta.address, wallets.administrator, neededAtomic + 1000n * oneUsdc)
      }

      const tx = await program.methods
        .createPool({
          memberCap,
          minimumDeposit: new BN(BigInt(Math.floor(minimumDeposit * 1e6)).toString()),
          memberObligationAmount: new BN(BigInt(Math.floor(memberObligationAmount * 1e6)).toString()),
          initialDeposit: new BN(BigInt(Math.floor(initialDeposit * 1e6)).toString()),
          enrollmentFee: new BN(BigInt(Math.floor(enrollmentFee * 1e6)).toString()),
          voteThreshold,
          votingPeriodSeconds: new BN(votingPeriodSeconds),
          timelockSeconds: new BN(timelockSeconds),
          cycleDurationSeconds: new BN(cycleDurationSeconds),
          creatorAliasHash: Array(32).fill(0),
          creatorEncryptionPublicKey: Array(32).fill(0),
          closureTiming: null, testingEnabled: payload.testingEnabled ?? true,
          spenderLimitDeadlineCycles: new BN(payload.spenderLimitDeadlineCycles ?? 1),
          withdrawalDeadlineCycles: new BN(payload.withdrawalDeadlineCycles ?? 1),
          configModificationDeadlineCycles: new BN(payload.configModificationDeadlineCycles ?? 1),
          spenderLimitExecutionMode: toExecutionModeArg(payload.spenderLimitExecutionMode),
          withdrawalExecutionMode: toExecutionModeArg(payload.withdrawalExecutionMode),
          configModificationExecutionMode: toExecutionModeArg(payload.configModificationExecutionMode),
        })
        .accounts({
          creator: wallets.creator.publicKey,
          global: globalPda,
          creatorUsdc: creatorUsdcAta.address,
          treasuryUsdc,
          pool: poolPda,
          vault: vaultPda,
          usdcMint: mint,
          creatorMember: creatorMemberPda,
        })
        .signers([wallets.creator])
        .rpc()

      return { tx, pool: poolPda.toBase58(), poolId: nextPoolId.toNumber(), vault: vaultPda.toBase58() }
    }

    case 'join_pool': {
      const { poolAddress, walletName = 'member2', initialDeposit = 25 } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for join_pool')
      const targetWallet = wallets[walletName as keyof typeof wallets]
      if (!targetWallet) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      if (poolAccount.isClosing) {
        throw new Error('Pool is closing; new members cannot join')
      }
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      // Fund target wallet if needed
      const bal = await connection.getBalance(targetWallet.publicKey)
      if (bal < LAMPORTS_PER_SOL) {
        const sig = await connection.requestAirdrop(targetWallet.publicKey, 2 * LAMPORTS_PER_SOL)
        await connection.confirmTransaction(sig, 'confirmed')
      }

      const userUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, targetWallet.publicKey)
      const userUsdcBal = await getAccount(connection, userUsdcAta.address)
      const neededAtomic = BigInt(Math.floor(initialDeposit * 1e6))
      if (userUsdcBal.amount < neededAtomic) {
        await mintTo(connection, wallets.administrator, mint, userUsdcAta.address, wallets.administrator, neededAtomic + 500n * oneUsdc)
      }

      const [memberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), targetWallet.publicKey.toBuffer()], programId)

      const tx = await program.methods
        .joinPool({
          initialDeposit: new BN(neededAtomic.toString()),
          aliasHash: Array(32).fill(1),
          encryptionPublicKey: Array(32).fill(2),
        })
        .accounts({
          user: targetWallet.publicKey,
          global: globalPda,
          pool: poolPubkey,
          userUsdc: userUsdcAta.address,
          vault: poolAccount.vault,
          member: memberPda,
        })
        .signers([targetWallet])
        .rpc()

      return { tx, member: memberPda.toBase58(), pool: poolAddress, wallet: targetWallet.publicKey.toBase58() }
    }

    case 'deposit': {
      const { poolAddress, walletName = 'creator', amount = 50 } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for deposit')
      const targetWallet = wallets[walletName as keyof typeof wallets]
      if (!targetWallet) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      if (poolAccount.isClosing) {
        throw new Error('Pool is closing; deposits are blocked')
      }
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      const [memberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), targetWallet.publicKey.toBuffer()], programId)
      const userUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, targetWallet.publicKey)
      const amountAtomic = BigInt(Math.floor(amount * 1e6))

      const tx = await program.methods
        .deposit(new BN(amountAtomic.toString()))
        .accounts({
          memberWallet: targetWallet.publicKey,
          global: globalPda,
          pool: poolPubkey,
          member: memberPda,
          sourceUsdc: userUsdcAta.address,
          vault: poolAccount.vault,
        })
        .signers([targetWallet])
        .rpc()

      return { tx, pool: poolAddress, amount, member: memberPda.toBase58() }
    }

    case 'set_alias': {
      const { poolAddress, walletName = 'creator', aliasText = 'Alice', encryptionKeyText = 'Key1' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for set_alias')
      const targetWallet = wallets[walletName as keyof typeof wallets]
      if (!targetWallet) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const [memberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), targetWallet.publicKey.toBuffer()], programId)

      const aliasHash = Array(32).fill(0)
      Buffer.from(aliasText).copy(Buffer.from(aliasHash))
      const encKey = Array(32).fill(0)
      Buffer.from(encryptionKeyText).copy(Buffer.from(encKey))

      const program = await getProgram()
      const tx = await program.methods
        .setAlias(aliasHash, encKey)
        .accounts({
          memberWallet: targetWallet.publicKey,
          pool: poolPubkey,
          member: memberPda,
        })
        .signers([targetWallet])
        .rpc()

      return { tx, pool: poolAddress, member: memberPda.toBase58(), aliasText }
    }

    case 'set_paused': {
      const { poolAddress, walletName, paused } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for set_paused')
      if (!walletName || !(wallets as any)[walletName]) throw new Error(`Invalid wallet name: ${walletName}`)
      if (typeof paused !== 'boolean') throw new Error('Missing or invalid paused parameter for set_paused')

      const memberKp = (wallets as any)[walletName]
      const poolPubkey = new PublicKey(poolAddress)
      const [memberPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), memberKp.publicKey.toBuffer()],
        programId
      )

      const program = await getProgram()
      const tx = await program.methods
        .setPaused(paused)
        .accounts({
          memberWallet: memberKp.publicKey,
          member: memberPda,
          pool: poolPubkey,
        })
        .signers([memberKp])
        .rpc()

      return { tx, pool: poolAddress, member: memberPda.toBase58(), paused }
    }

    case 'rollover_status':
    case 'open_closure_ballot':
    case 'vote_closure':
    case 'finalize_closure_ballot':
    case 'recover_closure':
    case 'settle_withdrawal':
    case 'collect_rebate':
    case 'materialize_successor': {
      const { poolAddress, walletName = 'creator' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for ' + action)
      const signer = wallets[walletName as keyof typeof wallets]
      if (!signer) throw new Error('Invalid wallet name: ' + walletName)
      const pool = new PublicKey(poolAddress)
      const op = rolloverOperator(await getProgram(), pool, signer)
      if (action === 'rollover_status') return op.status()
      if (action === 'recover_closure') return op.recover()
      if (action === 'open_closure_ballot') return op.ballotAction('open')
      if (action === 'finalize_closure_ballot') return op.ballotAction('finalize')
      if (action === 'vote_closure') {
        if (typeof payload.approve !== 'boolean') throw new Error('Missing closure vote choice')
        return op.ballotAction(payload.approve ? 'approve' : 'reject')
      }
      if (action === 'materialize_successor') {
        if (!payload.proposalAddress) throw new Error('Missing proposalAddress for materialize_successor')
        return op.successor(new PublicKey(payload.proposalAddress))
      }
      const key = action === 'settle_withdrawal' ? payload.index : payload.transition
      if (!/^(0|[1-9][0-9]{0,19})$/.test(String(key)) || (typeof key === 'number' && !Number.isSafeInteger(key))) {
        throw new Error('Invalid payment identifier')
      }
      return action === 'settle_withdrawal' ? op.settle(new BN(String(key))) :
        op.collect(new BN(String(key)), payload.destination ? new PublicKey(payload.destination) : undefined)
    }

    case 'roll_cycle':
    case 'test_roll_cycle': {
      const { poolAddress, crankerWallet, chunkSize, allChunks = true } = payload
      if (!poolAddress) throw new Error(`Missing poolAddress for ${action}`)
      if (chunkSize !== undefined && (!Number.isSafeInteger(chunkSize) || chunkSize <= 0)) {
        throw new Error('Invalid chunkSize: must be a positive integer')
      }
      const pool = new PublicKey(poolAddress)
      const program = await getProgram()
      const cranker = crankerWallet ? (wallets as Record<string, Keypair>)[crankerWallet] : wallets.administrator
      if (!cranker?.publicKey) throw new Error('Unknown cranker wallet')
      return crankBoundary(program, pool, cranker, await program.account.pool.fetch(pool, 'confirmed'),
        { chunkSize, allChunks, testing: action === 'test_roll_cycle', connection })
    }

    case 'test_advance_cycles': {
      const { poolAddress, count = 1 } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for test_advance_cycles')
      if (!Number.isSafeInteger(count) || count <= 0) throw new Error(`Invalid count for test_advance_cycles: ${count}`)
      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const runs = []
      for (let i = 0; i < count; i++) {
        const current = await program.account.pool.fetch(poolPubkey, 'confirmed')
        if (current.isClosing) break
        const run = await crankBoundary(program, poolPubkey, wallets.administrator, current,
          { testing: true, allChunks: true, connection })
        runs.push(run)
        if (!run.published) break
      }
      return { tx: runs.at(-1)?.tx, pool: poolAddress, count: runs.filter(r => r.published).length, runs }
    }

    case 'test_set_cycle': {
      const { poolAddress, cycle } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for test_set_cycle')
      if (typeof cycle !== 'number' || cycle < 0) throw new Error(`Invalid cycle for test_set_cycle: ${cycle}`)
      const poolPubkey = new PublicKey(poolAddress)

      const program = await getProgram()
      const tx = await program.methods
        .testSetCycle(new BN(cycle))
        .accounts({
          pool: poolPubkey,
        })
        .rpc()

      return { tx, pool: poolAddress, cycle }
    }

    case 'test_finalize_proposal': {
      const { poolAddress, proposalAddress } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for test_finalize_proposal')
      if (!proposalAddress) throw new Error('Missing proposalAddress for test_finalize_proposal')
      const poolPubkey = new PublicKey(poolAddress)
      const proposalPubkey = new PublicKey(proposalAddress)

      const program = await getProgram()
      const proposal = await program.account.proposal.fetch(proposalPubkey)
      const tx = await program.methods
        .testFinalizeProposal()
        .accounts({
          pool: poolPubkey,
          proposal: proposalPubkey,
        })
        .remainingAccounts(finalizationAccounts(proposal))
        .rpc()

      return { tx, pool: poolAddress, proposal: proposalAddress }
    }

    case 'create_proposal': {
      const { poolAddress, proposerWalletName = 'creator', actionKind = 'SetSpenderLimit', targetWalletName = 'member2', cap = 100, requestAddress = '' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for create_proposal')
      const proposer = wallets[proposerWalletName as keyof typeof wallets]
      if (!proposer) throw new Error(`Invalid proposerWalletName: ${proposerWalletName}`)

      const poolPubkey = new PublicKey(poolAddress)

      let targetMemberPubkey: PublicKey | null = null
      let actionPayload: any
      if (actionKind === 'SetSpenderLimit') {
        const targetWallet = wallets[targetWalletName as keyof typeof wallets]
        if (!targetWallet) throw new Error(`Invalid targetWalletName: ${targetWalletName}`)
        const [targetMemberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), targetWallet.publicKey.toBuffer()], programId)
        actionPayload = {
          setSpenderLimit: {
            member: targetMemberPda,
            cap: new BN(BigInt(Math.floor(cap * 1e6)).toString()),
          },
        }
      } else if (actionKind === 'ApproveWithdrawal') {
        if (!requestAddress) throw new Error('Missing requestAddress for ApproveWithdrawal action')
        actionPayload = {
          approveWithdrawal: {
            request: new PublicKey(requestAddress),
          },
        }
      } else if (actionKind === 'ConfigurationModification' || actionKind === 'configuration_modification') {
        const {
          voteThreshold = 5001,
          cycleDurationSeconds = 2592000,
          memberObligationAmount = 10,
          spenderLimitDeadlineCycles = 1,
          withdrawalDeadlineCycles = 1,
          configModificationDeadlineCycles = 1,
        } = payload
        actionPayload = {
          configurationModification: {
            voteThreshold: Number(voteThreshold),
            cycleDurationSeconds: new BN(cycleDurationSeconds),
            memberObligationAmount: new BN(BigInt(Math.floor(memberObligationAmount * 1e6)).toString()),
            spenderLimitDeadlineCycles: new BN(spenderLimitDeadlineCycles),
            withdrawalDeadlineCycles: new BN(withdrawalDeadlineCycles),
            configModificationDeadlineCycles: new BN(configModificationDeadlineCycles),
            spenderLimitExecutionMode: toExecutionModeArg(payload.spenderLimitExecutionMode),
            withdrawalExecutionMode: toExecutionModeArg(payload.withdrawalExecutionMode),
            configModificationExecutionMode: toExecutionModeArg(payload.configModificationExecutionMode),
          },
        }
      } else if (actionKind === 'ClosePool' || actionKind === 'close_pool') {
        throw new Error('Use open_closure_ballot for independent closure voting')
      } else if (actionKind === 'EvictMember' || actionKind === 'evict_member') {
        if (payload.targetMemberAddress) {
          targetMemberPubkey = new PublicKey(payload.targetMemberAddress)
        } else if (payload.targetWalletName) {
          const tw = wallets[payload.targetWalletName as keyof typeof wallets]
          if (!tw) throw new Error(`Invalid targetWalletName: ${payload.targetWalletName}`)
          const [pda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), tw.publicKey.toBuffer()], programId)
          targetMemberPubkey = pda
        } else if (payload.targetMember) {
          targetMemberPubkey = new PublicKey(payload.targetMember)
        } else {
          throw new Error('Missing targetMember or targetWalletName for EvictMember proposal')
        }
        actionPayload = {
          evictMember: {
            member: targetMemberPubkey,
          },
        }
      } else if (actionKind === 'AdmitMember' || actionKind === 'admit_member') {
        let candidateWalletPubkey: PublicKey
        if (payload.candidateWallet) {
          candidateWalletPubkey = new PublicKey(payload.candidateWallet)
        } else if (payload.candidateWalletAddress) {
          candidateWalletPubkey = new PublicKey(payload.candidateWalletAddress)
        } else if (payload.candidateWalletName) {
          const cw = wallets[payload.candidateWalletName as keyof typeof wallets]
          if (!cw) throw new Error(`Invalid candidateWalletName: ${payload.candidateWalletName}`)
          candidateWalletPubkey = cw.publicKey
        } else {
          throw new Error('Missing candidateWallet for AdmitMember proposal')
        }

        let vouchedByPubkey: PublicKey
        if (payload.vouchedBy) {
          vouchedByPubkey = new PublicKey(payload.vouchedBy)
        } else if (payload.inviterWalletName) {
          const iw = wallets[payload.inviterWalletName as keyof typeof wallets]
          if (!iw) throw new Error('Invalid inviter wallet')
          vouchedByPubkey = iw.publicKey
        } else {
          vouchedByPubkey = proposer.publicKey
        }
        const [inviter] = PublicKey.findProgramAddressSync(
          [Buffer.from('member'), poolPubkey.toBuffer(), vouchedByPubkey.toBuffer()], programId)
        if (payload.inviterMemberAddress && !inviter.equals(new PublicKey(payload.inviterMemberAddress))) {
          throw new Error('Inviter member does not match the vouching wallet')
        }

        actionPayload = {
          admitMember: {
            candidateWallet: candidateWalletPubkey,
            vouchedBy: vouchedByPubkey,
          },
        }
      } else {
        throw new Error(`Unsupported proposal action kind: ${actionKind}`)
      }

      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      if (actionPayload.configurationModification) {
        // Preserve the pool's rebate terms on unrelated configuration changes.
        actionPayload.configurationModification.rebateRate = poolAccount.rebateRate
        actionPayload.configurationModification.rebateCap = poolAccount.rebateCap
      }
      const nextProposalId = new BN(poolAccount.nextProposalId.toString())

      const [proposerMemberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), proposer.publicKey.toBuffer()], programId)
      const [proposalPda] = PublicKey.findProgramAddressSync([Buffer.from('proposal'), poolPubkey.toBuffer(), nextProposalId.toArrayLike(Buffer, 'le', 8)], programId)

      const candidate = actionPayload.admitMember?.candidateWallet
      const target = targetMemberPubkey ?? actionPayload.setSpenderLimit?.member ?? actionPayload.approveWithdrawal?.request ??
        (candidate && PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), candidate.toBuffer()], programId)[0])
      const remainingAccounts = target ? [{ pubkey: target, isWritable: false, isSigner: false }] : []
      const policy = payload.policy
      if (policy !== undefined && (!policy || typeof policy.blocking !== 'boolean' ||
          [policy.deferCycles, policy.reproposeAfter].some(n => n !== null && (!Number.isInteger(n) || n < 1 || n > 366)))) {
        throw new Error('Invalid execution policy')
      }
      const create = policy ? program.methods.createProposalWithTerms(actionPayload, policy) : program.methods.createProposal(actionPayload)
      const tx = await create
        .accounts({
          proposerWallet: proposer.publicKey,
          pool: poolPubkey,
          proposer: proposerMemberPda,
          proposal: proposalPda,
        })
        .remainingAccounts(remainingAccounts)
        .signers([proposer])
        .rpc()

      return { tx, proposal: proposalPda.toBase58(), proposalId: nextProposalId.toNumber(), pool: poolAddress }
    }

    case 'vote': {
      const { proposalAddress, voterWalletName = 'creator', approve = true } = payload
      if (!proposalAddress) throw new Error('Missing proposalAddress for vote')
      const voter = wallets[voterWalletName as keyof typeof wallets]
      if (!voter) throw new Error(`Invalid voterWalletName: ${voterWalletName}`)

      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const proposalAccount = await program.account.proposal.fetch(proposalPubkey)
      const [voterMemberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), proposalAccount.pool.toBuffer(), voter.publicKey.toBuffer()], programId)
      const [voteReceiptPda] = PublicKey.findProgramAddressSync([Buffer.from('vote'), proposalPubkey.toBuffer(), voterMemberPda.toBuffer()], programId)

      const tx = await program.methods
        .vote(approve)
        .accounts({
          voterWallet: voter.publicKey,
          pool: proposalAccount.pool,
          proposal: proposalPubkey,
          voter: voterMemberPda,
          receipt: voteReceiptPda,
        })
        .signers([voter])
        .rpc()

      return { tx, proposal: proposalAddress, voter: voter.publicKey.toBase58(), approve }
    }

    case 'finalize_proposal': {
      const { proposalAddress } = payload
      if (!proposalAddress) throw new Error('Missing proposalAddress for finalize_proposal')
      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const proposalAccount = await program.account.proposal.fetch(proposalPubkey)

      const tx = await program.methods
        .finalizeProposal()
        .accounts({
          pool: proposalAccount.pool,
          proposal: proposalPubkey,
        })
        .remainingAccounts(finalizationAccounts(proposalAccount))
        .rpc()

      return { tx, proposal: proposalAddress }
    }

    case 'execute_spender_limit': {
      const { proposalAddress, executorWalletName = 'creator' } = payload
      if (!proposalAddress) throw new Error('Missing proposalAddress for execute_spender_limit')
      const executor = wallets[executorWalletName as keyof typeof wallets]
      if (!executor) throw new Error(`Invalid executorWalletName: ${executorWalletName}`)

      throw new Error('Spender limits require collective budget acceptance at rollover')
    }

    case 'execute_configuration_modification': {
      const { proposalAddress, executorWalletName = 'creator' } = payload
      if (!proposalAddress) throw new Error('Missing proposalAddress for execute_configuration_modification')
      const executor = wallets[executorWalletName as keyof typeof wallets]
      if (!executor) throw new Error(`Invalid executorWalletName: ${executorWalletName}`)

      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const proposalAccount = await program.account.proposal.fetch(proposalPubkey)

      if (!proposalAccount.action.configurationModification) {
        throw new Error('Proposal action is not ConfigurationModification.')
      }

      const tx = await program.methods
        .executeConfigurationModification()
        .accounts({
          executor: executor.publicKey,
          pool: proposalAccount.pool,
          proposal: proposalPubkey,
        })
        .remainingAccounts(await earlierProposals(proposalAccount))
        .signers([executor])
        .rpc()

      return { tx, proposal: proposalAddress, pool: proposalAccount.pool.toBase58() }
    }

    case 'execute_close_pool': {
      const { poolAddress, proposalAddress, callerWalletName = 'creator' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for execute_close_pool')
      if (!proposalAddress) throw new Error('Missing proposalAddress for execute_close_pool')
      const caller = wallets[callerWalletName as keyof typeof wallets]
      if (!caller) throw new Error(`Invalid callerWalletName: ${callerWalletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)

      const tx = await program.methods
        .executeClosePool()
        .accounts({
          caller: caller.publicKey,
          global: globalPda,
          pool: poolPubkey,
          proposal: proposalPubkey,
          vault: poolAccount.vault,
        })
        .remainingAccounts(finalizationAccounts(await program.account.proposal.fetch(proposalPubkey)))
        .signers([caller])
        .rpc()

      return { tx, pool: poolAddress, proposal: proposalAddress }
    }

    case 'execute_evict_member': {
      const { poolAddress, proposalAddress, callerWalletName = 'creator', targetMemberAddress, prevMemberAddress, targetUsdcAddress } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for execute_evict_member')
      if (!proposalAddress) throw new Error('Missing proposalAddress for execute_evict_member')
      const caller = wallets[callerWalletName as keyof typeof wallets]
      if (!caller) throw new Error(`Invalid callerWalletName: ${callerWalletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const proposalAccount = await program.account.proposal.fetch(proposalPubkey)
      const poolAccount = await program.account.pool.fetch(poolPubkey)

      let targetMemberPubkey: PublicKey
      if (targetMemberAddress) {
        targetMemberPubkey = new PublicKey(targetMemberAddress)
      } else if (proposalAccount.action.evictMember) {
        targetMemberPubkey = proposalAccount.action.evictMember.member
      } else {
        throw new Error('Could not determine target member for execute_evict_member')
      }

      let prevMemberPubkey: PublicKey | null = null
      if (prevMemberAddress) {
        prevMemberPubkey = new PublicKey(prevMemberAddress)
      } else if (poolAccount.headMember && !poolAccount.headMember.equals(targetMemberPubkey)) {
        const allMembers = await publishedMembers(program, poolPubkey, poolAccount.currentCycle)
        const prev = allMembers.find((m: any) => m.account.nextMember && m.account.nextMember.equals(targetMemberPubkey))
        if (prev) {
          prevMemberPubkey = prev.publicKey
        }
      }

      const tx = await program.methods
        .executeEvictMember()
        .accounts({
          caller: caller.publicKey,
          global: globalPda,
          pool: poolPubkey,
          proposal: proposalPubkey,
          targetMember: targetMemberPubkey,
          prevMember: prevMemberPubkey,
          vault: poolAccount.vault,
          targetUsdc: targetUsdcAddress ? new PublicKey(targetUsdcAddress) : null,
          tokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        })
        .remainingAccounts(await earlierProposals(await program.account.proposal.fetch(proposalPubkey)))
        .signers([caller])
        .rpc()

      return { tx, pool: poolAddress, proposal: proposalAddress, evictedMember: targetMemberPubkey.toBase58() }
    }

    case 'execute_admit_member': {
      const { poolAddress, proposalAddress, payerWalletName = 'creator' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for execute_admit_member')
      if (!proposalAddress) throw new Error('Missing proposalAddress for execute_admit_member')
      const payer = wallets[payerWalletName as keyof typeof wallets]
      if (!payer) throw new Error(`Invalid payerWalletName: ${payerWalletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const proposalPubkey = new PublicKey(proposalAddress)
      const program = await getProgram()
      const proposalAccount = await program.account.proposal.fetch(proposalPubkey)

      if (!proposalAccount.action.admitMember) {
        throw new Error('Proposal action is not AdmitMember.')
      }

      const candidateWalletPubkey = proposalAccount.action.admitMember.candidateWallet
      const [inviterMemberPubkey] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), proposalAccount.action.admitMember.vouchedBy.toBuffer()], programId)

      const [candidateMemberPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), candidateWalletPubkey.toBuffer()],
        programId
      )

      const tx = await program.methods
        .executeAdmitMember()
        .accounts({
          payer: payer.publicKey,
          global: globalPda,
          pool: poolPubkey,
          proposal: proposalPubkey,
          inviterMember: inviterMemberPubkey,
          candidateMember: candidateMemberPda,
          systemProgram: anchor.web3.SystemProgram.programId,
        })
        .remainingAccounts(await earlierProposals(proposalAccount))
        .signers([payer])
        .rpc()

      return { tx, pool: poolAddress, proposal: proposalAddress, candidateMember: candidateMemberPda.toBase58() }
    }

    case 'claim_closure_refund': {
      const { poolAddress, walletName = 'creator' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for claim_closure_refund')
      const memberWallet = wallets[walletName as keyof typeof wallets]
      if (!memberWallet) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      if (!poolAccount.isClosing) throw new Error('Pool is not closing')
      const members = await publishedMembers(program, poolPubkey, poolAccount.currentCycle) as { publicKey: PublicKey; account: { nextMember: PublicKey | null } }[]
      await prepareClosureClaims(
        connection, programId, poolPubkey, poolAccount.vault, poolAccount.headMember?.toBase58() ?? null,
        new Map(members.map(({ publicKey, account }) => [publicKey.toBase58(), account.nextMember?.toBase58() ?? null])),
        transaction => program.provider.sendAndConfirm(transaction),
      )
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      const [memberPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), memberWallet.publicKey.toBuffer()],
        programId
      )
      const memberUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, memberWallet.publicKey)

      const tx = await program.methods
        .claimClosureRefund()
        .accounts({
          memberWallet: memberWallet.publicKey,
          global: globalPda,
          pool: poolPubkey,
          member: memberPda,
          vault: poolAccount.vault,
          memberUsdc: memberUsdcAta.address,
          tokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        })
        .signers([memberWallet])
        .rpc()

      return { tx, pool: poolAddress, member: memberPda.toBase58() }
    }

    case 'claim_eviction_refund': {
      const { poolAddress, walletName = 'member2' } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for claim_eviction_refund')
      const memberWallet = wallets[walletName as keyof typeof wallets]
      if (!memberWallet) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      if (poolAccount.isClosing) {
        const members = await publishedMembers(program, poolPubkey, poolAccount.currentCycle)
        await prepareClosureClaims(connection, programId, poolPubkey, poolAccount.vault, poolAccount.headMember?.toBase58() ?? null,
          new Map(members.map(({ publicKey, account }) => [publicKey.toBase58(), account.nextMember?.toBase58() ?? null])),
          transaction => program.provider.sendAndConfirm(transaction))
      }
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      const [memberPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), memberWallet.publicKey.toBuffer()],
        programId
      )
      const userUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, memberWallet.publicKey)

      const tx = await program.methods
        .claimEvictionRefund()
        .accounts({
          memberWallet: memberWallet.publicKey,
          global: globalPda,
          pool: poolPubkey,
          member: memberPda,
          vault: poolAccount.vault,
          userUsdc: userUsdcAta.address,
          tokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        })
        .signers([memberWallet])
        .rpc()

      return { tx, pool: poolAddress, member: memberPda.toBase58() }
    }

    case 'leave_pool': {
      const { poolAddress, walletName = 'member2', prevMemberAddress } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for leave_pool')
      const user = wallets[walletName as keyof typeof wallets]
      if (!user) throw new Error(`Invalid walletName: ${walletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint

      const [memberPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('member'), poolPubkey.toBuffer(), user.publicKey.toBuffer()],
        programId
      )
      const userUsdcAta = await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, user.publicKey)

      let prevMemberPubkey: PublicKey | null = null
      if (prevMemberAddress) {
        prevMemberPubkey = new PublicKey(prevMemberAddress)
      } else if (poolAccount.headMember && !poolAccount.headMember.equals(memberPda)) {
        const allMembers = await publishedMembers(program, poolPubkey, poolAccount.currentCycle)
        const prev = allMembers.find((m: any) => m.account.nextMember && m.account.nextMember.equals(memberPda))
        if (prev) {
          prevMemberPubkey = prev.publicKey
        }
      }

      const tx = await program.methods
        .leavePool()
        .accounts({
          user: user.publicKey,
          global: globalPda,
          pool: poolPubkey,
          member: memberPda,
          prevMember: prevMemberPubkey,
          userUsdc: userUsdcAta.address,
          vault: poolAccount.vault,
          tokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        })
        .signers([user])
        .rpc()

      return { tx, pool: poolAddress, member: memberPda.toBase58() }
    }

    case 'request_withdrawal': {
      const { poolAddress, requesterWalletName = 'member2', recipientAddress, amount = 10, requiresProposal = false } = payload
      if (!poolAddress) throw new Error('Missing poolAddress for request_withdrawal')
      const requester = wallets[requesterWalletName as keyof typeof wallets]
      if (!requester) throw new Error(`Invalid requesterWalletName: ${requesterWalletName}`)

      const poolPubkey = new PublicKey(poolAddress)
      const program = await getProgram()
      const poolAccount = await program.account.pool.fetch(poolPubkey)
      const nextRequestId = new BN(poolAccount.nextRequestId.toString())

      const [memberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolPubkey.toBuffer(), requester.publicKey.toBuffer()], programId)
      const [requestPda] = PublicKey.findProgramAddressSync([Buffer.from('request'), poolPubkey.toBuffer(), nextRequestId.toArrayLike(Buffer, 'le', 8)], programId)

      const globalAccount = await program.account.globalConfig.fetch(globalPda)
      const mint = globalAccount.usdcMint
      const recipientPubkey = recipientAddress ? new PublicKey(recipientAddress) : (await getOrCreateAssociatedTokenAccount(connection, wallets.administrator, mint, requester.publicKey)).address

      const tx = await program.methods
        .requestWithdrawal({
          recipient: recipientPubkey,
          amount: new BN(BigInt(Math.floor(amount * 1e6)).toString()),
          justificationHash: Array(32).fill(9),
          requiresProposal,
        })
        .accounts({
          memberWallet: requester.publicKey,
          pool: poolPubkey,
          member: memberPda,
          request: requestPda,
        })
        .signers([requester])
        .rpc()

      return { tx, request: requestPda.toBase58(), requestId: nextRequestId.toNumber(), pool: poolAddress }
    }

    case 'spend': {
      const { requestAddress, executorWalletName = 'creator', proposalAddress = null } = payload
      if (!requestAddress) throw new Error('Missing requestAddress for spend')
      if (proposalAddress !== null) throw new Error('Approved withdrawals settle only at rollover')
      const executor = wallets[executorWalletName as keyof typeof wallets]
      if (!executor) throw new Error(`Invalid executorWalletName: ${executorWalletName}`)

      const requestPubkey = new PublicKey(requestAddress)
      const program = await getProgram()
      const requestAccount = await program.account.withdrawalRequest.fetch(requestPubkey)
      if (requestAccount.requiresProposal) throw new Error('Approved withdrawals settle only at rollover')
      const poolAccount = await program.account.pool.fetch(requestAccount.pool)

      const [executorMemberPda] = PublicKey.findProgramAddressSync([Buffer.from('member'), requestAccount.pool.toBuffer(), executor.publicKey.toBuffer()], programId)
      const currentCycle = new BN(poolAccount.currentCycle.toString())
      const [spenderCyclePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('cycle'), requestAccount.pool.toBuffer(), requestAccount.requester.toBuffer(), currentCycle.toArrayLike(Buffer, 'le', 8)],
        programId
      )

      const accounts: any = {
        executor: executor.publicKey,
        global: globalPda,
        pool: requestAccount.pool,
        executorMember: executorMemberPda,
        requesterMember: requestAccount.requester,
        spenderCycle: spenderCyclePda,
        request: requestPubkey,
        vault: poolAccount.vault,
        recipientUsdc: requestAccount.recipient,
        proposal: null,
      }

      const tx = await program.methods
        .spend()
        .accounts(accounts)
        .signers([executor])
        .rpc()

      return { tx, request: requestAddress, amount: requestAccount.amount.toString() }
    }

    default:
      throw new Error(`Unknown action: ${action}`)
  }
}
