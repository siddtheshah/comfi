import { formatExactUsdc as usdc } from './solana'
import type { GovernanceSnapshot, Proposal, TreasurySnapshot, Withdrawal } from './governance'
import { failureReasons, type RolloverProgress } from '../../../extensions/comfi-mcp/src/rollover'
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
  const { progress, pool } = snapshot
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
    {forecast && <p>Estimate uses current votes and members. Changes in eligibility, successful actions or closure can change the total.</p>}
    {active && <p>{active.dueRequests.toString()} due · {active.failedRequests.toString()} failed · {active.delayedApprovals.toString()} delayed</p>}
    {progress?.lastCompletedCycle != null && <p><strong>Cycle {progress.lastCompletedCycle.toString()} confirmed</strong> · {progress.lastCompletedOperations.toString()} operations · {usdc(progress.lastRebatePaid)} rebate paid</p>}
    <p>Crankers pay SOL fees and account rent. Only the wallet that completes rollover can receive a USDC rebate.</p>
    <details><summary>How to resume rollover</summary>
      <p>Any wallet may submit the next batch. The keeper reads confirmed progress before continuing. For local development, run <code>npm run keeper:crank -- --once</code> with the matching cluster and cranker wallet.</p>
    </details>
  </section>
}

type Settlement = Pick<GovernanceSnapshot, 'proposals' | 'outcomes'>

export function PaymentDetails({ request, snapshot, proposal }: { request: Withdrawal; snapshot: Settlement; proposal?: Proposal }) {
  if (!request.requiresProposal) return null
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
    {request.status === 'Pending' && (!proposal || ['Open', 'Queued', 'Executable'].includes(proposal.state)) && <p>Requester pays the request fee. Voters pay their own SOL fees. Rollover delivers the full amount without another requester signature or settlement fee.</p>}
  </div>
}
