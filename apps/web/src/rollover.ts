import { estimateRolloverFunding } from '../../shared/rollover-funding.ts'
import { proposalEligibility, type GovernanceSnapshot } from './governance.ts'
import { PublicKey } from '@solana/web3.js'

// Forecast from the currently visible votes and linked roster. Once the
// boundary starts, only show the frozen plan supplied by the program.
export function forecastRollover(snapshot: GovernanceSnapshot) {
  const { pool, members, proposals, now } = snapshot
  const m = pool.metrics
  if (m.scanningWithdrawals || m.rolloverCursor || m.isClosing || snapshot.progress?.active) return null
  const boundary = pool.cycleStartedAt + pool.cycleDurationSeconds
  const cutoff = boundary > now ? boundary : now
  const current = pool.currentCycle
  const roster = members.filter(member => member.status === 'Active' || member.status === 'Leaving')
  let operations = 1n + BigInt(roster.length)
  const withdrawals = new Map<string, { amount: bigint }>()
  let closes = false
  for (const p of proposals) {
    if (p.pool !== pool.address) throw new Error('Proposal belongs to another pool')
    if (m.isLocked && p.action.kind !== 'ClosePool') continue
    if (p.state === 'Open' || p.state === 'Queued') {
      if (current < p.votingCycle || current > p.deadlineCycle) continue
      const { passed } = proposalEligibility(pool, p, now)
      if (current !== p.deadlineCycle && !(p.executionMode === 'threshold_met' && passed)) continue
      operations++
      if (!passed || m.proposalExecutionDelayCycles > 0n) continue
      const a = p.action
      const delay = a.kind === 'ConfigureAutomation' || a.kind === 'InvokeAutomation' || a.kind === 'UninstallAutomation'
        ? snapshot.installations?.find(i => i.address === a.installation)?.governance.timelockSeconds
        : pool.timelockSeconds
      if (delay !== 0n) continue
    } else if (p.state !== 'Executable' || p.executableCycle > current || p.executableAfter > cutoff) continue
    const action = p.action
    if (action.kind === 'ApproveWithdrawal') {
      const request = snapshot.withdrawals.find(r => r.address === action.request)
      if (!request || request.pool !== pool.address) return null
      if (request.requiresProposal && request.status === 'Pending' && (request.retryProposal === null || request.retryProposal === p.id)) {
        withdrawals.set(request.address, { amount: request.amount })
      }
    } else if (action.kind === 'ClosePool') {
      if (!closes) operations++
      closes = true
    } else operations++
  }
  if (closes) operations += BigInt(roster.filter(m => m.status === 'Active').length)
  return estimateRolloverFunding({
    vault: pool.vaultBalanceAtomic, nonConferred: m.totalNonConferredCapital, conferred: m.totalConferredCapital,
    otherReserves: m.withdrawalReserve, fundedMembers: BigInt(m.fundedMemberCount), rate: m.rebateRate, cap: m.rebateCap,
    otherOperations: operations, withdrawals,
  })
}

// A link can only select a review screen. Signing always uses a fresh read.
export function actionReview(search: string) {
  const params = new URLSearchParams(search)
  const action = params.get('comfiAction')
  if (action === null) return null
  const governance = ['review_proposal', 'execute_proposal', 'finalize_proposal', 'vote'].includes(action)
  const membership = ['claim_closure_refund', 'claim_eviction_refund', 'leave_pool'].includes(action)
  if (!governance && !membership && !['roll_cycle', 'open_closure_ballot', 'vote_closure', 'finalize_closure_ballot', 'recover_closure', 'settle_withdrawal', 'collect_rebate'].includes(action)) throw new Error('Unsupported ComFi action.')
  const pool = new PublicKey(params.get('pool') ?? '').toBase58()
  const wallet = params.has('wallet') ? new PublicKey(params.get('wallet')!).toBase58() : null
  const proposal = params.get('proposalId')
  if (governance && (!proposal || !/^(0|[1-9]\d*)$/.test(proposal) || BigInt(proposal) > (1n << 64n) - 1n)) {
    throw new Error('Invalid proposal ID in action link.')
  }
  if (action === 'vote' && !['yes', 'no'].includes(params.get('choice') ?? '')) throw new Error('Invalid vote in action link.')
  return { action, pool, wallet, proposal: governance ? proposal : null, tab: membership ? 'people' as const : 'proposals' as const }
}
