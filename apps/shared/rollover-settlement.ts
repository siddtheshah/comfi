import { PublicKey, type AccountMeta } from '@solana/web3.js'
import { selectMemberImage } from '../../extensions/comfi-mcp/src/rollover.ts'
import { rolloverGovernanceAccounts } from './rollover-governance.ts'
import { automation, inventoryItem, meta, type Pool, type Proposal, type State } from './rollover-state.ts'

async function budgetAccounts(s: State, p: Proposal) {
  const { program, pool, expected, derive } = s
  const budget = derive('budget', expected.transition)
  const accounts = [meta(budget, true)]
  if (!p.terms.group.budget || !p.terms.runtime.transition.eq(expected.transition)) return accounts
  accounts.push(meta(derive('receipt', expected.transition, p.id), true))
  const request = p.action.approveWithdrawal?.request
  if (expected.phase.budgetResults) {
    const { decision } = await program.account.budget.fetch(budget, 'confirmed')
    if (decision.accepted && p.action.setSpenderLimit) {
      accounts.push(...await rolloverGovernanceAccounts(program, pool, p, expected.cycle, true))
    } else if (!decision.accepted && request) {
      accounts.push(meta(request, true))
    }
  } else if (request) {
    const { installation, recipient, requester } = await program.account.withdrawalRequest.fetch(request, 'confirmed')
    const end = s.progress!.workCursor.isZero() ? s.control.liabilityTail
      : (await program.account.budget.fetch(budget, 'confirmed')).end
    accounts.push(meta(request, true), meta(derive('liability', end), true), meta(recipient), meta(installation ?? requester))
    if (installation) {
      const { implementationProgram } = await program.account.automationInstallation.fetch(installation, 'confirmed')
      const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
      accounts.push(meta(implementationProgram), meta(PublicKey.findProgramAddressSync([implementationProgram.toBuffer()], loader)[0]))
    }
  } else if (p.action.setSpenderLimit) {
    accounts.push(...await rolloverGovernanceAccounts(program, pool, p, expected.cycle))
  }
  return accounts
}

export async function actionAccounts(s: State) {
  const { program, pool, expected, derive } = s
  const { workCursor, unresolvedCount, locked, cutoff } = s.progress!
  if (workCursor.isNeg() || workCursor.gte(unresolvedCount)) throw new Error('Invalid action cursor')
  const { inventory, key, proposal: p } = await inventoryItem(s, workCursor)
  const { phase, transition, cycle } = expected
  const accounts = [meta(inventory), meta(key, true)]
  if (phase.budget || phase.budgetResults) {
    accounts.push(...await budgetAccounts(s, p))
  } else if (phase.effects) {
    if (automation(p.action) && p.terms.runtime.transition.eq(transition)) {
      accounts.push(meta(derive('receipt', transition, p.id)))
    }
  } else if (phase.terminal) {
    if (p.state.executable && p.action.approveWithdrawal) accounts.push(meta(p.action.approveWithdrawal.request, true))
  } else if (!locked && p.state.executable && p.terms.group.independent && !automation(p.action)
      && p.executableCycle.lte(cycle) && p.executableAfter.lte(cutoff)) {
    accounts.push(meta(derive('receipt', transition, p.id), true))
    if (s.now.lt(p.terms.runtime.expiry)) accounts.push(...await rolloverGovernanceAccounts(program, pool, p, cycle))
  }
  return { accounts, proposal: p }
}

export async function outcomeBatch(s: State, cranker: PublicKey) {
  const id = s.progress!.nextFailure
  if (!id || id.isNeg() || id.gte(s.current.nextProposalId)) throw new Error('Invalid withdrawal failure cursor')
  const approval = s.derive('proposal', id)
  const item = await s.program.account.proposal.fetch(approval, 'confirmed')
  const request = item.action.approveWithdrawal?.request
  if (!request) throw new Error('Missing failed withdrawal request')
  const outcome = PublicKey.findProgramAddressSync([Buffer.from('withdrawal-outcome'), approval.toBuffer()], s.program.programId)[0]
  return s.program.methods.recordWithdrawalFailure(s.expected)
    .accounts({ ...s.keys, cranker, approval, request, outcome })
}

// The committed pool still reports N. Both planning and member processing must
// follow the staged head, links and retained predecessor, including admissions.
export async function memberAccounts(s: State, chunkSize: number) {
  const { program, progress: p, expected } = s
  const coder = program.coder.accounts
  const root = p?.stagedPool.length ? coder.decode<Pool>('pool', Buffer.from(p.stagedPool)) : s.current
  const writing = expected.phase.members && p?.plannedOperations != null
  const previous = writing ? root.rolloverPrevMember : null
  let next = expected.phase.planning || expected.phase.closure ? p!.planNext
    : (writing && root.rolloverCursor) || root.headMember
  const accounts: AccountMeta[] = previous ? [meta(previous, true)] : []
  const version = BigInt(expected.cycle.addn(1).toString())
  for (let i = 0; i < chunkSize && next; i++) {
    const key: PublicKey = next
    if (accounts.some(a => a.pubkey.equals(key))) throw new Error('Cyclic rollover member list')
    const info = await program.provider.connection.getAccountInfo(key, 'confirmed')
    if (!info?.owner.equals(program.programId)) throw new Error('Invalid rollover member owner')
    const image = selectMemberImage(info.data, version)
    const member = coder.decode<{ pool: PublicKey, nextMember: PublicKey | null }>('member', Buffer.from(image))
    if (!member.pool.equals(s.pool)) throw new Error('Wrong rollover member pool')
    accounts.push(meta(key, Boolean(writing)))
    next = member.nextMember
  }
  return accounts
}

export function rollBatch(s: State, cranker: PublicKey, accounts: AccountMeta[], testing: boolean) {
  const { program, expected } = s
  const method = testing ? program.methods.testRollCycle(expected) : program.methods.rollCycle(expected)
  const cycleElectorate = s.derive('cycle-electorate', expected.cycle)
  return method.accounts({ ...s.keys, cranker, vault: s.current.vault, cycleElectorate }).remainingAccounts(accounts)
}

export function publicationAccounts(s: State) {
  return s.progress!.reservedRebate.gtn(0) ? [meta(s.derive('rebate', s.expected.transition), true)] : []
}
