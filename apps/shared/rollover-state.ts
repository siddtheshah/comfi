import BN from 'bn.js'
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountMeta, type Connection, type Keypair, type TransactionInstruction } from '@solana/web3.js'
import type { AccountsCoder } from '@coral-xyz/anchor'
import type { GovernanceProposal } from './rollover-governance.ts'
import type { RolloverAutomationAction, RolloverAutomationProgram } from './rollover-automation.ts'

type Variant = Record<string, object>
export type Snapshot = { nextProposalId: BN, currentCycle: BN, vault: PublicKey }
export type Pool = Snapshot & {
  headMember: PublicKey | null, rolloverCursor: PublicKey | null, rolloverPrevMember: PublicKey | null,
  isLocked: boolean, votingMaturationCycles: BN, votingMemberCount: number, fundedMemberCount: number,
  cycleStartedAt: BN, cycleDurationSeconds: BN, proposalExecutionDelayCycles: BN, timelockSeconds: BN,
}
export type Progress = {
  pool: PublicKey, active: boolean, endingCycle: BN, phase: Variant, plannedOperations: BN | null,
  planNext: PublicKey | null, workCursor: BN, unresolvedCount: BN, locked: boolean, cutoff: BN,
  pendingOperations: BN, reservedRebate: BN, nextFailure: BN | null, nextUnindexed: BN, stagedPool: Uint8Array,
  tallyBatches?: BN, scanCursor: BN, scanBound: BN, retainedCount: BN, upperBound: BN, governanceVoters: number,
  timelockSeconds: BN, executionDelay: BN,
}
type Checkpoint = { owner: Variant, phase: Variant, transition: BN, batch: BN, cycle: BN }
type Control = Omit<Checkpoint, 'cycle'> & { schema: number, pool: PublicKey, liabilityTail: BN, endingCycle: BN }
export type Proposal = GovernanceProposal & {
  id: BN, state: Variant, executableCycle: BN, executableAfter: BN,
  deadlineCycle: BN, votingCycle: BN, executionMode: Variant, yesVotes: number, noVotes: number,
  voteThreshold: number, targetIsVoter: boolean,
  terms: {
    tally?: { completed: number, available: BN, nextMember: PublicKey | null, turnoutBps: number },
    group: Variant, policy: { deferCycles: number | null },
    runtime: { firstEligible: BN | null, transition: BN, expiry: BN, disposition: Variant },
  },
  action: RolloverAutomationAction & { closePool?: object, approveWithdrawal?: { request: PublicKey } }
}
type Read<T> = { fetch(key: PublicKey, commitment: 'confirmed'): Promise<T> }
export type Method = {
  accounts(keys: Record<string, PublicKey>): Method
  remainingAccounts(accounts: AccountMeta[]): Method
  preInstructions(ix: TransactionInstruction[]): Method
  signers(keys: Keypair[]): Method
  rpc(options: { commitment: 'confirmed', preflightCommitment: 'confirmed' }): Promise<string>
}
export type Request = {
  pool: PublicKey, status: Variant, retryProposal: BN | null, requiresProposal: boolean,
  lastDueCycle: BN | null, recipient: PublicKey, requester: PublicKey, installation: PublicKey | null,
}
export type RolloverProgram = {
  provider: { connection: Pick<Connection, 'getMultipleAccountsInfo' | 'getAccountInfo'> }
  coder: { accounts: Pick<AccountsCoder, 'decode'> }
  account: {
    rolloverInventory: Read<{ ids: BN[] }>
    proposal: Read<Proposal>
    automationInstallation: Read<{ governance: { timelockSeconds: BN }, implementationProgram: PublicKey }>
    cycleElectorate: { fetchNullable(key: PublicKey, commitment: 'confirmed'): Promise<{ electorate: { governanceVoters: number } | null } | null> }
    withdrawalRequest: Read<Request>
    budget: Read<{ decision: Variant, end: BN }>
    rolloverProgress: { fetchNullable(key: PublicKey, commitment: 'confirmed'): Promise<Progress | null> }
  }
  methods: {
    rollCycle(expected: Checkpoint): Method
    testRollCycle(expected: Checkpoint): Method
    attemptAutomation(expected: Checkpoint): Method
    indexRolloverProposals(page: BN): Method
    tallyProposalCycle(page: BN, cursor: BN, expected: Checkpoint): Method
    scanRolloverWithdrawals(page: BN, cursor: BN, expected: Checkpoint): Method
    recordWithdrawalFailure(expected: Checkpoint): Method
  }
} & RolloverAutomationProgram

export function checkedId(value: BN) {
  if (!BN.isBN(value) || value.isNeg() || value.bitLength() > 64) {
    throw new RangeError('Inventory counters must be unsigned 64-bit integers')
  }
  return value
}
export const meta = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isWritable, isSigner: false })

export function addresses(programId: PublicKey, pool: PublicKey) {
  return (seed: string, ...ids: BN[]) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), ...ids.map(id => checkedId(id).toArrayLike(Buffer, 'le', 8))], programId,
  )[0]
}

export async function readState(program: RolloverProgram, pool: PublicKey) {
  const derive = addresses(program.programId, pool)
  const keys = { pool, control: derive('control'), progress: derive('rollover') }
  // One bank snapshot also supplies the time used to select the timeout account suffix.
  const [root, lock, work, clock] = await program.provider.connection.getMultipleAccountsInfo(
    [keys.pool, keys.control, keys.progress, SYSVAR_CLOCK_PUBKEY], 'confirmed',
  )
  if (!root?.owner.equals(program.programId) || !lock?.owner.equals(program.programId)
      || (work && !work.owner.equals(program.programId)) || !clock || clock.data.length < 40) {
    throw new Error('Missing or invalid rollover checkpoint accounts')
  }
  const coder = program.coder.accounts
  const current = coder.decode<Pool>('pool', root.data)
  const control = coder.decode<Control>('control', lock.data)
  const progress = work ? coder.decode<Progress>('rolloverProgress', work.data) : null
  const now = new BN(clock.data.readBigInt64LE(32).toString())
  const { owner, phase, transition, batch } = control
  const expected = { owner, phase, transition, batch, cycle: current.currentCycle }
  if (control.schema !== 1 || !control.pool.equals(pool) || (progress && !progress.pool.equals(pool))
      || Boolean(owner.rollover) !== Boolean(progress?.active)
      || (progress && !progress.phase[Object.keys(phase)[0]])
      || (progress?.active && (!progress.endingCycle.eq(current.currentCycle)
        || !control.endingCycle.eq(current.currentCycle) || !progress.upperBound.eq(current.nextProposalId)))) {
    throw new Error('Inconsistent rollover checkpoint')
  }
  return { program, pool, derive, keys, current, control, progress, expected, now, poolBytes: root.data }
}
export type State = Awaited<ReturnType<typeof readState>>

export async function inventoryItem(s: State, cursor: BN) {
  const page = checkedId(cursor).divn(64)
  const inventory = s.derive('rollover-inventory', page)
  const { ids } = await s.program.account.rolloverInventory.fetch(inventory, 'confirmed')
  const id = ids[cursor.modn(64)]
  if (!id || checkedId(id).gte(s.current.nextProposalId)) throw new Error('Invalid rollover inventory ID')
  const key = s.derive('proposal', id)
  const proposal = await s.program.account.proposal.fetch(key, 'confirmed')
  if (!proposal.id.eq(id)) throw new Error('Missing indexed rollover proposal')
  return { page, inventory, id, key, proposal }
}

export const automation = (a: Proposal['action']) =>
  a.installAutomation ?? a.configureAutomation ?? a.invokeAutomation ?? a.uninstallAutomation
