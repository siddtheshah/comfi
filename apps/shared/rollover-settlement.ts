import BN from 'bn.js'
import { ComputeBudgetProgram, PublicKey, type AccountMeta, type Keypair, type TransactionInstruction } from '@solana/web3.js'
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { rolloverGovernanceAccounts, type GovernanceProposal } from './rollover-governance.ts'
import { rolloverAutomationAccounts, type RolloverAutomationProgram, type RolloverAutomationAction } from './rollover-automation.ts'

type SettlementState = {
  active: boolean, endingCycle: BN, phase: Record<string, object>, plannedOperations: BN | null,
  planNext: PublicKey | null, workCursor: BN, unresolvedCount: BN, locked: boolean, cutoff: BN,
  rebateRate: BN, rebateCap: BN, reservedRebate: BN,
}
type Proposal = GovernanceProposal & {
  state: { executable?: object }, executableCycle: BN, executableAfter: BN,
  action: RolloverAutomationAction & { closePool?: object, approveWithdrawal?: { request: PublicKey } }
}
type Read<T> = { fetch(key: PublicKey, commitment: 'confirmed'): Promise<T> }
type SettlementProgram = RolloverAutomationProgram & {
  account: {
    pool: Read<{ currentCycle: BN, headMember: PublicKey | null, vault: PublicKey, usdcMint?: PublicKey }>
    rolloverProgress: Read<SettlementState>
    rolloverInventory: Read<{ ids: BN[] }>
    member: Read<{ nextMember: PublicKey | null }>
    proposal: Read<Proposal>
  }
  provider: { connection: { getAccountInfo(key: PublicKey, commitment: 'confirmed'): Promise<{ data: Buffer, owner: PublicKey } | null> } }
  methods: {
    rollCycle(): {
      accounts(keys: Record<string, PublicKey>): {
        remainingAccounts(accounts: AccountMeta[]): {
          preInstructions(ix: TransactionInstruction[]): {
            signers(keys: Keypair[]): { rpc(options: { commitment: 'confirmed' }): Promise<string> }
          }
        }
      }
    }
  }
}
const meta = (pubkey: PublicKey, isWritable = false) => ({ pubkey, isWritable, isSigner: false })

async function actionAccounts(program: SettlementProgram, pool: PublicKey, state: SettlementState, terminal: boolean) {
  const cursor = state.workCursor
  if (cursor.isNeg() || cursor.gte(state.unresolvedCount)) throw new Error('Invalid action cursor')
  const derive = (seed: string, id: BN) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), id.toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  const inventory = derive('rollover-inventory', cursor.divn(64))
  const { ids } = await program.account.rolloverInventory.fetch(inventory, 'confirmed')
  const id = ids[cursor.modn(64)]
  if (!id || id.isNeg() || id.bitLength() > 64) throw new Error('Missing rollover action ID')
  const key = derive('proposal', id)
  const proposal = await program.account.proposal.fetch(key, 'confirmed')
  const { action } = proposal
  const accounts: AccountMeta[] = [meta(inventory), meta(key, true)]
  if (!proposal.state.executable) return accounts
  if (terminal) {
    if (action.approveWithdrawal) accounts.push(meta(action.approveWithdrawal.request, true))
  } else if (!state.locked && !action.approveWithdrawal && !action.closePool
      && proposal.executableCycle.lte(state.endingCycle) && proposal.executableAfter.lte(state.cutoff)) {
    const suffix = action.installAutomation || action.configureAutomation || action.invokeAutomation || action.uninstallAutomation
      ? await rolloverAutomationAccounts(program, pool, action)
      : await rolloverGovernanceAccounts(program, pool, proposal, state.endingCycle)
    accounts.push(...suffix)
  }
  return accounts
}

// Plan and tally from the linked list, including any members admitted by the
// preceding action pass. Never use a cached list from before that pass.
async function linkedBatch(program: SettlementProgram, head: PublicKey | null) {
  const accounts: AccountMeta[] = []
  let next = head
  while (next && accounts.length < 16) {
    if (accounts.some(a => a.pubkey.equals(next!))) throw new Error('Cyclic rollover member list')
    accounts.push(meta(next))
    next = (await program.account.member.fetch(next, 'confirmed')).nextMember
  }
  return accounts
}

// A batch never signs for a requester. Only the completing wallet can receive
// the rebate. ATA creation and payment succeed or roll back together.
export async function settlementBatch(
  program: SettlementProgram, pool: PublicKey, progress: PublicKey, cranker: Keypair,
  state: SettlementState | null, expectedCycle: BN, startPlan = false,
) {
  const current = await program.account.pool.fetch(pool, 'confirmed')
  if (!current.currentCycle.eq(expectedCycle)) throw new Error('Stale rollover cycle')
  const phase = state?.phase ?? {}
  const before: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })]
  let accounts: AccountMeta[]
  if (startPlan) {
    accounts = await linkedBatch(program, current.headMember)
  } else if (!state?.active) {
    throw new Error('Inactive rollover')
  } else if (phase.actions || phase.terminal) {
    accounts = await actionAccounts(program, pool, state, Boolean(phase.terminal))
  } else if (phase.planning || phase.closure) {
    accounts = await linkedBatch(program, state.planNext)
  } else if (phase.completion && state.reservedRebate.gtn(0)) {
    const vault = await program.provider.connection.getAccountInfo(current.vault, 'confirmed')
    if (!vault?.owner.equals(TOKEN_PROGRAM_ID) || vault.data.length < 165) throw new Error('Invalid rollover vault')
    const mint = new PublicKey(vault.data.subarray(0, 32))
    const ata = getAssociatedTokenAddressSync(mint, cranker.publicKey)
    before.push(createAssociatedTokenAccountIdempotentInstruction(cranker.publicKey, ata, cranker.publicKey, mint))
    accounts = [meta(ata, true), meta(TOKEN_PROGRAM_ID)]
  } else {
    throw new Error('Invalid rollover settlement phase')
  }
  const cycleElectorate = PublicKey.findProgramAddressSync(
    [Buffer.from('cycle-electorate'), pool.toBuffer(), expectedCycle.toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  const keys = { pool, vault: current.vault, progress, cycleElectorate, cranker: cranker.publicKey }
  const unique = new Set([...Object.values(keys), ...accounts.map(a => a.pubkey)].map(k => k.toBase58()))
  if (unique.size > 27) throw new Error('Rollover action exceeds the transaction account budget')
  return program.methods.rollCycle().accounts(keys).remainingAccounts(accounts)
    .preInstructions(before).signers([cranker]).rpc({ commitment: 'confirmed' })
}

export type { SettlementProgram, SettlementState }
