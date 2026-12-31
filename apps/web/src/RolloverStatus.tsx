import { decodePoolAccountData, formatExactUsdc as usdc } from './solana'
import type { GovernanceSnapshot, Proposal, TreasurySnapshot, Withdrawal } from './governance'
import { effectiveWithdrawalStatus, failureReasons, type RolloverProgress } from '../../../extensions/comfi-mcp/src/rollover'
import { forecastRollover } from './rollover'
import { CopyAddress } from './CopyAddress'

const phases = {
  Idle: 'Awaiting rollover', Proposals: 'Resolving votes', Shortfall: 'Recording a funding shortfall',
  Members: 'Updating members', Completed: 'Completed', Payments: 'Paying approved requests',
  Outcomes: 'Recording outcomes', Actions: 'Executing approvals', Planning: 'Counting remaining work',
  Closure: 'Tallying refunds', Completion: 'Awaiting completion', Terminal: 'Closing pending approvals',
  Budget: 'Checking the budget', Effects: 'Applying approved changes', BudgetResults: 'Recording budget results',
} satisfies Record<RolloverProgress['phase'], string>

export function RolloverStatus({ snapshot }: { snapshot: GovernanceSnapshot | TreasurySnapshot }) {
  const { progress, pool, operator } = snapshot
  const control = operator?.control, budget = operator?.budget
  const staged = progress?.active && progress.stagedPool.length ? decodePoolAccountData(pool.address, progress.stagedPool) : null
  const active = progress?.active ? progress : null
  const settings = active ?? pool.metrics
  const forecast = 'receipts' in snapshot ? forecastRollover(snapshot) : null
  const count = active?.plannedOperations ?? forecast?.operations
  const rebate = active?.plannedOperations != null ? active.reservedRebate : forecast?.rebate
  return <section className="rollover-status" aria-label="Rollover status">
    <div className="section-head compact">
      <h3>Cycle {(active?.endingCycle ?? pool.currentCycle).toString()} rollover</h3>
      <span className="tag">{active ? phases[active.phase] : pool.metrics.isClosing ? 'Closed' : 'Awaiting rollover'}</span>
    </div>
    {!pool.metrics.isClosing || active ? <div className="pool-chain-grid">
      <div className="chain-spec"><small>{active ? 'Committed operations' : 'Estimated operations'}</small>
        <strong>{active?.pendingOperations.toString() ?? count?.toString() ?? 'Awaiting plan'}{active && count !== undefined && ` of ${count}`}</strong></div>
      <div className="chain-spec"><small>Per operation</small><strong>{usdc(settings.rebateRate)}</strong></div>
      <div className="chain-spec"><small>Cycle cap</small><strong>{usdc(settings.rebateCap)}</strong></div>
      <div className="chain-spec"><small>{active ? 'Reserved rebate' : 'Estimated rebate'}</small>
        <strong>{rebate !== undefined ? usdc(rebate) : 'Awaiting plan'}</strong></div>
    </div> : null}
    {control && <>
      <p><strong>Committed cycle {String(pool.currentCycle)}</strong> · Roster v{String(pool.metrics.electorate.version)} · Configuration v{String(control.configVersion)} · {pool.memberCount} members, {pool.metrics.fundedMemberCount} funded</p>
      {active && <>
        <p>Transition #{String(control.transition)} · Batch {String(control.batch)} · Scan {String(control.scanCursor)} of {String(control.inventoryBound)} · Work cursor {String(control.workCursor)} · {String(active.committedAutomations)} provider calls committed</p>
        {staged ? <p><strong>Staged for cycle {String(pool.currentCycle + 1n)}</strong> · {staged.memberCount} members, {staged.metrics.fundedMemberCount} funded · {usdc(staged.hasPendingConfig ? staged.pendingMemberObligationAmountAtomic : staged.memberObligationAmountAtomic)} obligation. These values may change before publication.</p> : <p>No staged pool image yet.</p>}
      </>}
      {budget && <p>Budget #{String(budget.transition)} · {budget.decision === 'Staging' && pool.metrics.isClosing ? 'Discarded' : budget.decision} · {usdc(budget.requested)} requested · {usdc(budget.paid)} delivered · {usdc(budget.reserved)} reserved</p>}
      <p><strong>Outstanding payments {usdc(control.outstanding)}</strong> · Earned unpaid rebates {usdc(control.rebateReserve)}</p>
      {operator && (operator.rebates.length > 0 || operator.executions.length > 0) && <details><summary>Execution and rebate history</summary>
        {operator.executions.map(e => <p key={e.address}>Cycle {String(e.cycle)} · Proposal #{String(e.proposal)} · {e.disposition}{e.reason !== 'None' && ' · ' + e.reason} · {String(e.operations)} operations</p>)}
        {operator.rebates.map(r => <p key={r.address}>Cycle {String(r.cycle)} · {usdc(r.amount)} {r.paid ? 'paid' : 'earned, awaiting delivery'} · <CopyAddress address={r.cranker} label="cranker" /></p>)}
      </details>}
    </>}
    {forecast && <p>Estimate uses current votes and members. Changes in eligibility, successful actions or closure can change the total.</p>}
    {active && <p>{active.dueRequests.toString()} due · {active.failedRequests.toString()} failed · {active.delayedApprovals.toString()} delayed</p>}
    {progress?.lastCompletedCycle != null && <p><strong>Cycle {progress.lastCompletedCycle.toString()} confirmed</strong> · {progress.lastCompletedOperations.toString()} operations · {usdc(progress.lastRebatePaid)} rebate paid</p>}
    <p>Crankers pay SOL fees and account rent. The completing wallet earns any funded rebate. Anyone can deliver it from Governance.</p>
    <details><summary>How to resume rollover</summary>
      <p>Any wallet may submit the next batch. The keeper reads confirmed progress before continuing. For local development, run <code>npm run keeper:crank -- --once</code> with the matching cluster and cranker wallet.</p>
    </details>
  </section>
}

type Settlement = Pick<GovernanceSnapshot, 'proposals' | 'outcomes' | 'operator'> & { pool: TreasurySnapshot['pool'] }

export function PaymentDetails({ request, snapshot, proposal }: { request: Withdrawal; snapshot: Settlement; proposal?: Proposal }) {
  if (!request.requiresProposal) return null
  const status = snapshot.operator && effectiveWithdrawalStatus(request, snapshot.operator, snapshot.pool.metrics.isClosing)
  if (status === 'PoolClosed') return <p>Pool closed before this request became payable.</p>
  if (request.status === 'Outstanding') return status === 'Outstanding'
    ? <p>Liability #{String(request.liabilityIndex)} · Reserved and awaiting delivery. Any wallet may deliver from Governance.</p>
    : <p>Staged request. No accepted liability yet.</p>
  const attempts = proposal ? [proposal] : snapshot.proposals.filter(p => p.action.kind === 'ApproveWithdrawal' && p.action.request === request.address)
  return <div className="payment-details">
    {attempts.map(p => {
      const result = snapshot.outcomes?.find(o => o.approval === p.address)
      if (result) {
        const successor = snapshot.proposals.find(v => v.address === result.successor && v.action.kind === 'ApproveWithdrawal' && v.action.request === request.address)
        return <p key={p.address}>Cycle {result.endingCycle.toString()} · #{p.id.toString()} failed. {failureReasons[result.reason]}{' '}
          {successor ? <><a href={proposal ? `#proposal-${successor.id}` : `?comfiAction=review_proposal&pool=${request.pool}&proposalId=${successor.id}`}>Fresh vote #{successor.id.toString()}</a> started at 0–0. Current tally · YES {successor.yesVotes} · NO {successor.noVotes}</>
            : result.successor ? <>Replacement <CopyAddress address={result.successor} label="replacement proposal" /></> : 'No replacement vote.'}
        </p>
      }
      if (p.state === 'FundingFailed' || p.state === 'PaymentFailed') return <p key={p.address}>#{p.id.toString()} failed. {request.failure ? failureReasons[request.failure] : ''} Awaiting the outcome record.</p>
      if (p.state === 'Executable' && request.status === 'Pending') return <p key={p.address}>#{p.id.toString()} approved · Earliest eligible rollover ends cycle {p.executableCycle.toString()} or later, after {new Date(Number(p.executableAfter) * 1000).toLocaleString()}. Payment remains pending.</p>
      return null
    })}
    {request.status === 'Spent' && (!proposal || proposal.state === 'Executed') && <p><strong>Confirmed receipt · {usdc(request.amount)}</strong>{request.lastDueCycle !== null && ` in cycle ${request.lastDueCycle}`} · <CopyAddress address={request.recipient} label="paid recipient account" /></p>}
    {request.status === 'Pending' && !proposal && !attempts.length && <p>Awaiting a withdrawal proposal.</p>}
    {request.status === 'Pending' && (!proposal || ['Open', 'Queued', 'Executable'].includes(proposal.state)) && <p>Requester pays the request fee. Voters pay their own SOL fees. Budget acceptance reserves the full amount. Any wallet can then submit delivery.</p>}
  </div>
}
