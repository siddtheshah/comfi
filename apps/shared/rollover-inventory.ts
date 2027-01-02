import BN from 'bn.js'
import { ComputeBudgetProgram, PublicKey, type Keypair, type AccountMeta } from '@solana/web3.js'
import { rolloverAutomationAccounts } from './rollover-automation.ts'
import { scanBatch } from './rollover-scan.ts'
import { actionAccounts, memberAccounts, outcomeBatch, publicationAccounts, rollBatch } from './rollover-settlement.ts'
import {
  addresses, automation, checkedId, inventoryItem, meta, readState,
  type Method, type Proposal, type RolloverProgram, type Snapshot, type State,
} from './rollover-state.ts'

type Progress = { nextUnindexed: BN, unresolvedCount: BN }
type InventoryProgram = {
  programId: PublicKey
  account: { rolloverProgress: { fetchNullable(key: PublicKey, commitment: 'confirmed'): Promise<Progress | null> } }
  methods: {
    indexRolloverProposals(page: BN): {
      accounts(keys: Record<string, PublicKey>): {
        remainingAccounts(metas: AccountMeta[]): {
          signers(keys: Keypair[]): { rpc(options: { commitment: 'confirmed' }): Promise<string> }
        }
      }
    }
  }
}

export function rolloverProgressAddress(programId: PublicKey, pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('rollover'), pool.toBuffer()], programId)[0]
}

const confirmed = { commitment: 'confirmed', preflightCommitment: 'confirmed' } as const

function indexBatch(program: InventoryProgram, pool: PublicKey, bound: BN, cranker: Keypair, state: Progress | null) {
  const next = state ? checkedId(state.nextUnindexed) : new BN(0)
  const unresolved = state ? checkedId(state.unresolvedCount) : new BN(0)
  if (unresolved.gt(next) || next.gt(bound)) throw new Error('Inconsistent rollover inventory')
  if (next.eq(bound)) return null
  const derive = addresses(program.programId, pool)
  const page = unresolved.divn(64)
  const limit = Math.min(20, 64 - unresolved.modn(64))
  const accounts: AccountMeta[] = []
  for (let id = next; id.lt(bound) && accounts.length < limit; id = id.addn(1)) {
    accounts.push(meta(derive('proposal', id)))
  }
  return program.methods.indexRolloverProposals(page).accounts({
    pool, progress: derive('rollover'), control: derive('control'),
    inventory: derive('rollover-inventory', page), cranker: cranker.publicKey,
  }).remainingAccounts(accounts).signers([cranker])
}

export async function indexNewProposals(
  program: InventoryProgram, pool: PublicKey, upperBound: BN, cranker: Keypair,
): Promise<string[]> {
  const signatures: string[] = []
  if (checkedId(upperBound).isZero()) return signatures
  const progress = rolloverProgressAddress(program.programId, pool)
  const read = () => program.account.rolloverProgress.fetchNullable(progress, 'confirmed')
  let state = await read()
  for (;;) {
    const method = indexBatch(program, pool, upperBound, cranker, state)
    if (!method) return signatures
    const before = state?.nextUnindexed ?? new BN(0)
    try {
      signatures.push(await method.rpc(confirmed))
    } catch (error) {
      state = await read()
      if (!state?.nextUnindexed.gt(before)) throw error
      continue
    }
    state = await read()
    if (!state?.nextUnindexed.gt(before)) throw new Error('Rollover inventory did not advance')
  }
}

type Options = { chunkSize?: number, allChunks?: boolean, testing?: boolean, maxBatches?: number }
type Result = {
  txs: string[], inventoryTxs: string[], waiting: boolean, errors: string[], published: boolean, reconciled: number
}

const send = (method: Method, cranker?: Keypair) => method
  .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })])
  .signers(cranker ? [cranker] : []).rpc(confirmed)

function pending(s: State, p: Proposal) {
  return automation(p.action) && p.terms.runtime.transition.eq(s.expected.transition)
    && p.terms.runtime.disposition.pending
}

// Attempts commit independently without changing Control.batch. Check the
// exact proposal's disposition after an ambiguous send. A failed installation
// cannot monopolize the mandatory cursor or hold up another installation.
async function attempt(s: State, p: Proposal, result: Result) {
  const { program, pool, expected, derive } = s
  const proposal = derive('proposal', p.id)
  const receipt = derive('receipt', expected.transition, p.id)
  try {
    const [installation, ...suffix] = await rolloverAutomationAccounts(
      program, pool, p.action, s.now.gte(p.terms.runtime.expiry),
    )
    if (suffix.length + 6 > 26) throw new Error('Automation exceeds the transaction account budget')
    const method = program.methods.attemptAutomation(expected)
      .accounts({ ...s.keys, proposal, receipt, installation: installation.pubkey }).remainingAccounts(suffix)
    // Only the fee payer signs this instruction. The cranker is not an account.
    result.txs.push(await send(method))
  } catch (error) {
    const after = await program.account.proposal.fetch(proposal, 'confirmed')
    if (pending(s, after)) {
      result.errors.push(`Proposal ${p.id}: ${String(error)}`)
      return false
    }
    result.reconciled++
    return true
  }
  if (pending(s, await program.account.proposal.fetch(proposal, 'confirmed'))) {
    throw new Error('Confirmed automation attempt did not resolve its proposal')
  }
  return true
}

// Payments can change the batch number without advancing rollover. Never
// infer the outcome of a cursor write from a signature or batch number alone.
function position(s: State) {
  const p = s.progress
  return [s.current.currentCycle, s.control.transition, Object.keys(s.control.phase)[0],
    p?.nextUnindexed ?? 0, p?.scanCursor, p?.tallyBatches, p?.workCursor, p?.planNext, p?.plannedOperations, p?.pendingOperations, p?.nextFailure].join('/')
}

export async function runRollover(
  program: RolloverProgram, pool: PublicKey, snapshot: Snapshot, cranker: Keypair, options: Options = {},
): Promise<Result> {
  return run(program, pool, snapshot, cranker, options, false)
}

async function run(
  program: RolloverProgram, pool: PublicKey, snapshot: Snapshot, cranker: Keypair, options: Options, stopBeforeMembers: boolean,
): Promise<Result> {
  const { testing = false, chunkSize = 20, allChunks = true, maxBatches = Number.MAX_SAFE_INTEGER } = options
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('Invalid chunkSize: must be a positive integer')
  if (!Number.isSafeInteger(maxBatches) || maxBatches <= 0) throw new Error('Invalid maxBatches: must be a positive integer')
  const cycle = checkedId(snapshot.currentCycle)
  const bound = checkedId(snapshot.nextProposalId)
  const signer = cranker.publicKey
  const result: Result = { txs: [], inventoryTxs: [], waiting: false, errors: [], published: false, reconciled: 0 }
  const limit = () => result.txs.length + result.inventoryTxs.length + result.reconciled >= maxBatches
  let wroteMembers = false
  let s = await readState(program, pool)
  for (;;) {
    const { progress, current, expected } = s
    if (current.currentCycle.eq(cycle.addn(1))) return { ...result, published: true }
    if (!current.currentCycle.eq(cycle) || !current.nextProposalId.eq(bound) || !current.vault.equals(snapshot.vault)) {
      throw new Error('Stale rollover snapshot')
    }
    if (expected.owner.closure) throw new Error('Closure owns the rollover lock')
    if (limit()) return result
    const phase = expected.phase
    const writing = phase.members && progress?.plannedOperations != null
    if (writing && (stopBeforeMembers || (!allChunks && wroteMembers))) return result

    const indexing = indexBatch(program, pool, bound, cranker, progress)
    let submit: () => Promise<string>
    if (indexing) {
      if (progress?.active) throw new Error('Incomplete active rollover inventory')
      submit = () => indexing.rpc(confirmed)
    } else {
      let method: Method
      if (phase.proposals || (!progress?.active && progress?.unresolvedCount.gtn(0))) {
        method = await scanBatch(s, signer)
      } else if (phase.outcomes) {
        method = await outcomeBatch(s, signer)
      } else {
        let accounts: AccountMeta[]
        if (phase.actions || phase.effects || phase.budget || phase.budgetResults || phase.terminal) {
          const item = await actionAccounts(s)
          if (phase.effects && pending(s, item.proposal)) {
            if (!await attempt(s, item.proposal, result)) {
              const blocked = new Set([automation(item.proposal.action)!.installation.toBase58()])
              for (let i = progress!.workCursor.addn(1); i.lt(progress!.unresolvedCount) && !limit(); i = i.addn(1)) {
                const { proposal } = await inventoryItem(s, i)
                if (!pending(s, proposal)) continue
                const installation = automation(proposal.action)!.installation.toBase58()
                if (!blocked.has(installation) && !await attempt(s, proposal, result)) blocked.add(installation)
              }
              return { ...result, waiting: true }
            }
            s = await readState(program, pool)
            continue
          }
          accounts = item.accounts
        } else if (phase.completion) {
          accounts = publicationAccounts(s)
        } else if (phase.idle || phase.completed || phase.members || phase.planning || phase.closure) {
          // 20 new links plus a retained predecessor and separate payer
          // serialize to 1,231 bytes with the checkpoint and compute limit.
          accounts = await memberAccounts(s, Math.min(chunkSize, 20))
        } else {
          throw new Error(`Unsupported rollover phase ${Object.keys(phase)[0]}`)
        }
        method = rollBatch(s, signer, accounts, testing)
      }
      submit = () => send(method, cranker)
    }
    const before = position(s)
    try {
      const signature = await submit()
      if (indexing) result.inventoryTxs.push(signature)
      else result.txs.push(signature)
    } catch (error) {
      s = await readState(program, pool)
      if (position(s) === before) throw error
      result.reconciled++
      if (writing) wroteMembers = true
      continue
    }
    s = await readState(program, pool)
    if (position(s) === before) throw new Error(`Confirmed rollover batch did not advance at ${before} (batch ${s.expected.batch})`)
    if (writing) wroteMembers = true
  }
}

function signatures(result: Result) {
  if (result.waiting) throw new Error(result.errors.join('\n'))
  return [...result.inventoryTxs, ...result.txs]
}

export async function prepareRollover(program: RolloverProgram, pool: PublicKey, snapshot: Snapshot, cranker: Keypair) {
  return signatures(await run(program, pool, snapshot, cranker, {}, true))
}

export async function finishWithdrawalOutcomes(program: RolloverProgram, pool: PublicKey, cranker: Keypair) {
  const { current, progress } = await readState(program, pool)
  return progress?.active ? signatures(await runRollover(program, pool, current, cranker)) : []
}
