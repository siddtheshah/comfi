import { effectiveWithdrawalStatus } from '../../../extensions/comfi-mcp/src/rollover.ts'
import { proposalEligibility, standaloneProof, type GovernanceSnapshot } from './governance.ts'
import { closureState } from './operator.ts'
import { formatExactUsdc as formatUsdc } from './solana.ts'

export function describeGovernance(snapshot: GovernanceSnapshot, wallet?: string) {
  const { pool, progress, operator, proposals, withdrawals, now } = snapshot
  if (!operator?.control) throw new Error('Pool control unavailable. Check the pool migration before acting.')
  const { control, ballot, budget, liabilities, rebates, executions } = operator
  const closure = closureState(snapshot, wallet)
  const closed = pool.metrics.isClosing || control.owner === 'Closure'
  const lines = [
    `Pool ${pool.address}. Next boundary ${pool.cycleStartedAt + pool.cycleDurationSeconds}.`,
    `Committed cycle #${pool.currentCycle}, roster v${pool.metrics.electorate.version}, configuration v${control.configVersion}. Chain time ${now} (Unix seconds).`,
    `Transition #${control.transition}, ${control.owner} / ${control.phase}, batch ${control.batch}.`,
  ]
  if (progress?.active) {
    lines.push(`Staged roster v${control.stagedVersion}, configuration v${control.stagedConfigVersion}. ${progress.stagedPool.length ? 'Pool changes await publication.' : 'No staged pool image yet.'} Provisional rebate ${formatUsdc(progress.reservedRebate)}.`)
  }
  if (ballot) {
    lines.push(`Closure ballot #${ballot.sequence} (${ballot.result}), roster v${ballot.rosterVersion}. ${ballot.yes} yes, ${ballot.no} no. Requires ${closure.requiredYes} of ${ballot.denominator} ${ballot.fallback ? 'contributors' : 'funded voters'} (${ballot.thresholdBps / 100}%). Deadline ${ballot.deadline}, notice ${ballot.noticeSeconds}s.`)
    if (closure.canFinalize) lines.push('Review finalization in Governance.')
    if (closure.canVote) lines.push('Your wallet can vote in Governance.')
    if (closure.voted) lines.push('Your vote is already recorded.')
  }
  if (closed) lines.push(`Pool closed. Notice ends at ${closure.noticeEnd}. Pending successors are inactive.`)
  else if (closure.queuedBoundary) {
    lines.push(`Closure queued for transition #${closure.queuedBoundary}. Recovery deadline ${closure.recoveryAt}. ${closure.canRecover ? 'Anyone can recover closure now.' : 'Only this boundary may finish.'}`)
  } else if (closure.won) lines.push('Closure won. No rollover is owed.')
  else if (progress?.active) lines.push('Any wallet can resume the current checkpoint.')
  else if (now >= pool.cycleStartedAt + pool.cycleDurationSeconds) lines.push('The next rollover is due.')
  if (budget) lines.push(`Budget #${budget.transition} ${budget.decision}. Requested ${formatUsdc(budget.requested)}, paid ${formatUsdc(budget.paid)}, reserved ${formatUsdc(budget.reserved)}.`)
  lines.push(`Outstanding withdrawals ${formatUsdc(control.outstanding)}. Earned unpaid rebates ${formatUsdc(control.rebateReserve)}.`)
  for (const r of withdrawals) {
    const status = effectiveWithdrawalStatus(r, operator, closed)
    const detail = status === 'Outstanding' ? ` Liability #${r.liabilityIndex} can be settled by any wallet without another vote.`
      : status === 'Pending' && r.status === 'Outstanding' ? ' Unaccepted and not payable.' : ''
    lines.push(`Withdrawal #${r.id} ${formatUsdc(r.amount)} — ${status}.${detail}`)
  }
  for (const r of rebates) lines.push(`Rebate #${r.transition} ${formatUsdc(r.amount)} for ${r.cranker} — ${r.paid ? 'paid' : 'earned, collectible'}.`)
  for (const p of proposals) {
    const eligibility = proposalEligibility(pool, p, now, snapshot.cycleElectorates?.[String(p.deadlineCycle)])
    const { group, policy, runtime } = p.terms
    const action = p.action
    const accepted = action.kind === 'ApproveWithdrawal' && liabilities.some(l => l.request === action.request && l.transition === runtime.transition)
    const unresolved = ['Open', 'Queued', 'Executable'].includes(p.state)
    const state = unresolved && accepted ? 'Accepted' : closed && unresolved ? 'PoolClosed' : p.state
    const review = !closed && !closure.won && !progress?.active && eligibility.canExecute && Array.isArray(standaloneProof(snapshot, p))
    lines.push(`Proposal #${p.id} ${action.kind} — ${state}. ${p.yesVotes} yes, ${p.noVotes} no, required ${eligibility.required ?? 'unavailable'}. ${p.executionMode}, deadline cycle ${p.deadlineCycle}. ${group}, ${policy.blocking ? 'blocking' : 'nonblocking'}, defer ${policy.deferCycles ?? 0} cycles, repropose after ${policy.reproposeAfter ?? 'disabled'}. ${runtime.disposition} (${runtime.reason}), expiry ${runtime.expiry}.${review ? ' Review execution in Governance.' : ''}`)
  }
  for (const e of executions) lines.push(`Receipt #${e.transition} proposal #${e.proposal}: ${e.disposition} (${e.reason}).`)
  return lines.join('\n')
}
