import { settlementBatch, type SettlementProgram, type SettlementState } from './rollover-settlement.ts'
import BN from 'bn.js'
import { PublicKey, type Keypair, type AccountMeta } from '@solana/web3.js'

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

function checkedId(value: BN) {
  if (!BN.isBN(value) || value.isNeg() || value.bitLength() > 64) {
    throw new RangeError('Inventory counters must be unsigned 64-bit integers')
  }
  return value
}

// Bound work to the observed pool counter. A concurrent proposal forces the
// on-chain rollover guard to reject the stale plan, never to skip an ID.
export async function indexNewProposals(
  program: InventoryProgram, pool: PublicKey, upperBound: BN, cranker: Keypair,
): Promise<string[]> {
  const signatures: string[] = []
  if (checkedId(upperBound).isZero()) return signatures
  const progress = rolloverProgressAddress(program.programId, pool)
  const derive = (seed: string, id: BN) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), id.toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  let previous: BN | undefined
  for (;;) {
    const state = await program.account.rolloverProgress.fetchNullable(progress, 'confirmed')
    const next = state ? checkedId(state.nextUnindexed) : new BN(0)
    const unresolved = state ? checkedId(state.unresolvedCount) : new BN(0)
    if (unresolved.gt(next) || next.gt(upperBound)) throw new Error('Inconsistent rollover inventory')
    if (previous && next.lte(previous)) throw new Error('Rollover inventory did not advance')
    if (next.eq(upperBound)) return signatures

    // A batch must fit even if every proposal is still unresolved.
    const page = unresolved.divn(64)
    const limit = Math.min(20, 64 - unresolved.modn(64))
    const accounts: AccountMeta[] = []
    for (let id = next; id.lt(upperBound) && accounts.length < limit; id = id.addn(1)) {
      accounts.push({ pubkey: derive('proposal', id), isSigner: false, isWritable: false })
    }
    signatures.push(await program.methods.indexRolloverProposals(page)
      .accounts({ pool, progress, inventory: derive('rollover-inventory', page), cranker: cranker.publicKey })
      .remainingAccounts(accounts).signers([cranker]).rpc({ commitment: 'confirmed' }))
    previous = next
  }
}

type ScanProgram = InventoryProgram & {
  account: {
    rolloverProgress: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<Progress & {
      phase?: { payments?: object }, nextPayment?: BN | null,
      active: boolean, withdrawalsFunded: boolean | null, endingCycle: BN, scanCursor: BN, scanBound: BN, retainedCount: BN
    }> }
    withdrawalRequest?: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{
      requester: PublicKey, recipient: PublicKey, installation: PublicKey | null
    }> }
    automationInstallation?: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{ implementationProgram: PublicKey }> }
    rolloverInventory: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{ ids: BN[] }> }
    proposal: { fetchMultiple(keys: PublicKey[], commitment: 'confirmed'): Promise<Array<{
      deadlineCycle?: BN
      state: { executable?: object, open?: object, queued?: object }
      action: {
        approveWithdrawal?: { request: PublicKey }
        configureAutomation?: { installation: PublicKey }
        invokeAutomation?: { installation: PublicKey }
        uninstallAutomation?: { installation: PublicKey }
      }
    } | null>> }
  }
  methods: {
    rollCycle?(): ReturnType<InventoryProgram['methods']['indexRolloverProposals']>
    failRolloverWithdrawals(page: BN, cursor: BN, cycle: BN): ReturnType<InventoryProgram['methods']['indexRolloverProposals']>
    scanRolloverWithdrawals(page: BN, cursor: BN, cycle: BN): ReturnType<InventoryProgram['methods']['indexRolloverProposals']>
  }
}

// Read live proposals even when no new IDs were allocated. Each transaction
// names its expected cycle and cursor so an outdated plan cannot advance twice.
export async function prepareRollover(
  program: ScanProgram, pool: PublicKey, snapshot: { nextProposalId: BN, currentCycle: BN, vault: PublicKey }, cranker: Keypair,
): Promise<string[]> {
  const bound = checkedId(snapshot.nextProposalId)
  const cycle = checkedId(snapshot.currentCycle)
  const signatures = await indexNewProposals(program, pool, bound, cranker)
  const progress = rolloverProgressAddress(program.programId, pool)
  const derive = (seed: string, id: BN) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), id.toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  // Older scan-only clients need no settlement accounts until a new phase
  // is actually reached. Full Anchor clients expose these IDL namespaces.
  const settlement = program as unknown as SettlementProgram
  if (bound.isZero() && !(await program.account.rolloverProgress.fetchNullable(progress, 'confirmed'))) {
    signatures.push(await settlementBatch(settlement, pool, progress, cranker, null, cycle, true))
  }
  const seen = new Set<string>()
  let lastPayment: BN | undefined
  let previous: { cursor: BN, shortfall: boolean } | undefined
  for (;;) {
    const state = await program.account.rolloverProgress.fetch(progress, 'confirmed')
    const count = checkedId(state.active ? state.scanBound : state.unresolvedCount)
    const retained = state.active ? checkedId(state.retainedCount) : new BN(0)
    const cursor = state.active ? checkedId(state.scanCursor) : new BN(0)
    if (!state.nextUnindexed.eq(bound) || count.gt(bound) || cursor.gt(count) || retained.gt(cursor)
        || (state.active && !state.endingCycle.eq(cycle))) throw new Error('Inconsistent withdrawal scan')
    const work = state as unknown as SettlementState
    const phase = work.phase ?? {}
    const startPlan = state.active ? phase.members && work.plannedOperations === null : count.isZero()
    if (phase.actions || phase.planning || startPlan) {
      const checkpoint = [Object.keys(phase)[0], work.workCursor, work.planNext].join('/')
      if (seen.has(checkpoint)) throw new Error('Rollover work did not advance')
      seen.add(checkpoint)
      signatures.push(await settlementBatch(settlement, pool, progress, cranker, work, cycle, Boolean(startPlan)))
      previous = undefined
      continue
    }
    // The scan links distinct due approvals in reverse ID order. Re-read
    // the committed head after every payment, including across crankers.
    if (state.phase?.payments) {
      if (!state.active || !state.withdrawalsFunded || !cursor.eq(count) || !state.nextPayment
          || checkedId(state.nextPayment).gte(bound) || (lastPayment && state.nextPayment.gte(lastPayment))) {
        throw new Error('Invalid rollover payment cursor')
      }
      if (!program.account.withdrawalRequest || !program.methods.rollCycle) throw new Error('Missing rollover payment IDL')
      const proposal = derive('proposal', state.nextPayment)
      const [item] = await program.account.proposal.fetchMultiple([proposal], 'confirmed')
      const request = item?.action.approveWithdrawal?.request
      if (!item?.state.executable || !request) throw new Error('Missing executable withdrawal approval')
      const payment = await program.account.withdrawalRequest.fetch(request, 'confirmed')
      const meta = (pubkey: PublicKey, isWritable = false) => ({ pubkey, isWritable, isSigner: false })
      const accounts = [
        meta(proposal, true), meta(request, true), meta(payment.installation ?? payment.requester, !payment.installation),
        meta(payment.recipient, true), meta(new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')),
      ]
      if (payment.installation) {
        if (!program.account.automationInstallation) throw new Error('Missing automation installation IDL')
        const { implementationProgram } = await program.account.automationInstallation.fetch(payment.installation, 'confirmed')
        const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
        accounts.push(meta(implementationProgram), meta(PublicKey.findProgramAddressSync([implementationProgram.toBuffer()], loader)[0]))
      }
      signatures.push(await program.methods.rollCycle()
        .accounts({ pool, vault: snapshot.vault, progress, cycleElectorate: derive('cycle-electorate', cycle), cranker: cranker.publicKey })
        .remainingAccounts(accounts).signers([cranker]).rpc({ commitment: 'confirmed' }))
      lastPayment = state.nextPayment
      previous = undefined
      continue
    }
    // A shortfall starts a second, separately guarded pass at cursor zero.
    const shortfall = state.active && state.withdrawalsFunded === false
    if (previous && (previous.shortfall || !shortfall) && cursor.lte(previous.cursor)) {
      throw new Error('Withdrawal scan did not advance')
    }
    if (cursor.eq(count)) return signatures
    const page = cursor.divn(64)
    const inventory = derive('rollover-inventory', page)
    const { ids } = await program.account.rolloverInventory.fetch(inventory, 'confirmed')
    const start = cursor.modn(64)
    // Up to two accounts per approval, plus the instruction's fixed accounts.
    const size = Math.min(10, 64 - start, 64 - retained.modn(64), count.sub(cursor).cmpn(10) > 0 ? 10 : count.sub(cursor).toNumber())
    const keys = ids.slice(start, start + size).map(id => derive('proposal', checkedId(id)))
    if (keys.length !== size) throw new Error('Incomplete withdrawal inventory page')
    const proposals = await program.account.proposal.fetchMultiple(keys, 'confirmed')
    const accounts: AccountMeta[] = []
    const outputPage = retained.divn(64)
    if (outputPage.lt(page)) {
      accounts.push({ pubkey: derive('rollover-inventory', outputPage), isSigner: false, isWritable: true })
    }
    for (const [index, pubkey] of keys.entries()) {
      const proposal = proposals[index]
      if (!proposal) throw new Error('Missing indexed rollover proposal')
      // Leave room for both companions of an overdue withdrawal or
      // installation vote. Never split a proposal from its companion accounts.
      const historical = !shortfall && (proposal.state.open || proposal.state.queued) && proposal.deadlineCycle?.lt(cycle)
      if (accounts.length + (historical ? 3 : 2) > 21) break
      accounts.push({ pubkey, isSigner: false, isWritable: true })
      const open = !shortfall && (proposal.state.open || proposal.state.queued)
      const governed = proposal.action.configureAutomation ?? proposal.action.invokeAutomation
        ?? proposal.action.uninstallAutomation
      if (open && governed) {
        accounts.push({ pubkey: governed.installation, isSigner: false, isWritable: true })
      }
      if (historical && proposal.deadlineCycle) {
        accounts.push({ pubkey: derive('cycle-electorate', checkedId(proposal.deadlineCycle)), isSigner: false, isWritable: false })
      }
      const approval = proposal.action.approveWithdrawal
      if ((open || proposal.state.executable) && approval) {
        accounts.push({ pubkey: approval.request, isSigner: false, isWritable: true })
      }
    }
    const batch = shortfall
      ? program.methods.failRolloverWithdrawals(page, cursor, cycle)
      : program.methods.scanRolloverWithdrawals(page, cursor, cycle)
    signatures.push(await batch
      .accounts({ pool, vault: snapshot.vault, progress, inventory, cranker: cranker.publicKey })
      .remainingAccounts(accounts).signers([cranker]).rpc({ commitment: 'confirmed' }))
    previous = { cursor, shortfall }
  }
}

type OutcomeProgram = {
  programId: PublicKey
  account: {
    rolloverProgress: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{
      active: boolean, phase: { outcomes?: object }, endingCycle: BN, upperBound: BN, nextFailure: BN | null
    }> }
    pool: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{
      currentCycle: BN, nextProposalId: BN, isClosing: boolean
    }> }
    proposal: { fetch(key: PublicKey, commitment: 'confirmed'): Promise<{
      action: { approveWithdrawal?: { request: PublicKey } }
    }> }
  }
  methods: {
    recordWithdrawalFailure(): {
      accounts(keys: Record<string, PublicKey | null>): {
        signers(keys: Keypair[]): { rpc(options: { commitment: 'confirmed' }): Promise<string> }
      }
    }
  }
}

// Called after member processing and before resuming an interrupted boundary.
// A lost RPC response must never be interpreted as a payment failure.
export async function finishWithdrawalOutcomes(
  program: OutcomeProgram, pool: PublicKey, cranker: Keypair,
): Promise<string[]> {
  const progress = rolloverProgressAddress(program.programId, pool)
  const proposalKey = (id: BN) => PublicKey.findProgramAddressSync(
    [Buffer.from('proposal'), pool.toBuffer(), checkedId(id).toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  const signatures: string[] = []
  const seen = new Set<string>()
  for (;;) {
    const state = await program.account.rolloverProgress.fetch(progress, 'confirmed')
    const work = state as unknown as SettlementState
    if (work.phase.terminal || work.phase.closure || work.phase.completion) {
      const checkpoint = [Object.keys(work.phase)[0], work.workCursor, work.planNext].join('/')
      if (seen.has(checkpoint)) throw new Error('Rollover completion did not advance')
      seen.add(checkpoint)
      signatures.push(await settlementBatch(program as unknown as SettlementProgram,
        pool, progress, cranker, work, checkedId(work.endingCycle).addn(1)))
      continue
    }
    if (!state.phase.outcomes) return signatures
    const id = state.nextFailure
    if (!state.active || !id || checkedId(id).gte(checkedId(state.upperBound)) || seen.has(id.toString())) {
      throw new Error('Invalid withdrawal failure cursor')
    }
    seen.add(id.toString())
    const approval = proposalKey(id)
    const item = await program.account.proposal.fetch(approval, 'confirmed')
    const request = item.action.approveWithdrawal?.request
    if (!request) throw new Error('Missing failed withdrawal request')
    const current = await program.account.pool.fetch(pool, 'confirmed')
    if (!current.currentCycle.eq(checkedId(state.endingCycle).addn(1))) throw new Error('Invalid withdrawal failure cycle')
    const outcome = PublicKey.findProgramAddressSync([Buffer.from('withdrawal-outcome'), approval.toBuffer()], program.programId)[0]
    const successor = current.isClosing ? null : proposalKey(current.nextProposalId)
    signatures.push(await program.methods.recordWithdrawalFailure()
      .accounts({ pool, progress, approval, request, cranker: cranker.publicKey, outcome, successor })
      .signers([cranker]).rpc({ commitment: 'confirmed' }))
  }
}
