import { CopyAddress } from './CopyAddress'
import { type GovernanceSnapshot, type Proposal } from './governance'
import { closureState, type OperatorAction } from './operator'
import { formatExactUsdc as usdc } from './solana'

const date = (time: bigint) => new Date(Number(time) * 1000).toLocaleString()
const fields = ['vote threshold', 'cycle duration', 'member obligation', 'limit deadline', 'withdrawal deadline',
  'configuration deadline', 'limit mode', 'withdrawal mode', 'configuration mode', 'rebate rate', 'rebate cap']

export function VoteTerms({ proposal }: { proposal: Proposal }) {
  const { group, baseCycle, targetVersion, policy, configMask, runtime } = proposal.terms
  const first = runtime.firstEligible
  const threshold = Math.max(proposal.voteThreshold, ['SetSpenderLimit', 'ConfigurationModification', 'EvictMember', 'InstallAutomation'].includes(proposal.action.kind) ? 6667 : 5001)
  return <div className="vote-terms">
    <strong>{group === 'Closure' ? 'Legacy closure' : group} · {(threshold / 100).toFixed(2)}% threshold</strong>
    {group === 'Closure' ? <p>Absolute deadline {date(proposal.deadline)}. Resolve this existing vote through the closure queue.</p> : <>
      <p>Base cycle {String(baseCycle)} · Target version {String(targetVersion)}
        {configMask !== 0 && <> · Only changes {fields.filter((_, i) => configMask & (1 << i)).join(', ')}</>}</p>
      <p>{policy.blocking ? 'Blocks rollover for up to 195 minutes' : 'Nonblocking · 75-minute window'} from the boundary · {policy.deferCycles === null ? 'No deferral' :
        first === null ? `May defer ${policy.deferCycles} cycles from first eligibility` : `Eligible through cycle ${first + BigInt(policy.deferCycles)}`} · {policy.reproposeAfter === null ? 'No automatic revote' : `Revote after ${policy.reproposeAfter} cycle(s) on failure`}</p>
      {group === 'Budget' && <p>All due budget changes succeed or fail together at rollover. Limits apply next cycle and reserve no cash.</p>}
      {(runtime.transition > 0n || runtime.predecessor !== null) && <p>{runtime.disposition}{runtime.reason !== 'None' && ` · ${runtime.reason}`}
        {runtime.expiry > 0n && ` · Attempt deadline ${date(runtime.expiry)}`}
        {runtime.predecessor !== null && ` · Replaces #${runtime.predecessor}`}
        {runtime.successor !== null ? ` · Replaced by #${runtime.successor}` : runtime.successorDue !== null && ` · Fresh vote due cycle ${runtime.successorDue}`}</p>}
    </>}
  </div>
}

export function OperatorPanel({ snapshot, wallet, disabled, submit }: {
  snapshot: GovernanceSnapshot; wallet?: string; disabled: boolean; submit: (op: OperatorAction) => void
}) {
  const state = snapshot.operator
  if (!state?.control) return null
  const { control, ballot } = state
  const { pool } = snapshot, m = pool.metrics
  const c = closureState(snapshot, wallet)
  const payments = state.liabilities.filter(l => !l.paid)
  const rebates = state.rebates.filter(r => !r.paid)
  return <>
    <section className="rollover-status" aria-label="Closure ballot" id="closure-ballot">
      <div className="section-head compact">
        <h3>Closure ballot{ballot && ` #${ballot.sequence}`}</h3>
        <span className="tag">{m.isClosing ? 'Closing' : c.queuedBoundary ? 'Closure queued' : c.won ? 'Closure approved' : m.closureTally && c.blocked ? 'Closure blocked' : c.canFinalize ? 'Voting ended' : ballot?.result ?? 'No ballot'}</span>
      </div>
      {ballot && <>
        {m.closureTally ? <>
          <p>Nomination by <CopyAddress address={ballot.nominator!} label="nominator" short={8} /></p>
          <p><strong>Objection credits · {String(c.objections)} received · {String(c.needed)} needed to block</strong></p>
          <p>{String(c.capacity)} available voting credits through completed cycles. {String(c.support)} in support.
            {ballot.result === 'Voting' && !c.canFinalize && ' The threshold can change until the deadline.'}</p>
        </> : <p><strong>YES {String(ballot.yes)} · NO {String(ballot.no)}</strong> · {String(c.requiredYes)} YES required from {String(ballot.denominator)} {ballot.fallback ? 'prior contributors' : 'funded members'} at roster version {String(ballot.rosterVersion)} ({ballot.thresholdBps / 100}%).</p>}
        <p>Voting deadline {date(ballot.deadline)} · {String(ballot.noticeSeconds)} seconds of notice after approval.</p>
        {c.voted && <p>Your vote was recorded as {c.voted.approve ? 'YES' : 'NO'}.</p>}
      </>}
      {c.queuedBoundary > 0n && <p><strong>Closure follows transition {String(c.queuedBoundary)}.</strong> Recovery deadline {date(c.recoveryAt)}. {c.canRecover ? 'Recover now to discard unpublished changes and close at the committed cycle. Accepted payments remain owed.' : 'Any wallet can finish this rollover before the deadline.'}</p>}
      {c.noticeEnd > 0n && <p>Closure notice ends {date(c.noticeEnd)}. Refunds require a completed tally.</p>}
      {m.closureTally && <>
        {wallet && <p>Unrealized benefit before any shortfall · <strong>{usdc(c.unrealized)} USDC</strong></p>}
        {!m.isClosing && !c.won && <>
          <p>Silence allows closure. Objections block at 10% of available voting credits, rounded up to at least one.</p>
          <p>{!wallet ? 'Connect a wallet to check eligibility.' : c.canOpen ? 'You can nominate closure now.'
            : c.repeat ? 'Another wallet must nominate before you can nominate again.'
            : c.canNominateNext ? 'You can nominate next if this ballot is blocked.'
            : 'Nomination requires positive unrealized benefit.'}</p>
          {wallet && ballot?.result === 'Voting' && !c.canFinalize && <p>{c.canVote
            ? 'You can object. Your choice carries forward each eligible cycle.'
            : 'You are currently ineligible to object.'}</p>}
        </>}
        {m.isClosing && <>
          <p><strong>Refund progress</strong> · {control.journalVerified ? 'Liabilities verified' :
            `Checking liabilities (${control.liabilityCursor} of ${control.liabilityTail})`} · {m.refundPhase === 'Ready'
            ? 'Claims tallied' : m.refundPhase === 'Counting' ? 'Counting claims' : 'Tally pending'}</p>
          {wallet && <p>{c.refundClaimed ? 'Your refund was claimed.' : c.escrowOutstanding > 0n
            ? `Unclaimed eviction escrow · ${usdc(c.escrowOutstanding)} USDC` : !c.unrealized
            ? 'No outstanding benefit.' : c.noticeEnd > snapshot.now ? 'Your refund is waiting for the notice period to end.'
            : 'Your refund is unclaimed.'}</p>}
        </>}
      </>}
      <div className="governance-actions">
        {!m.isClosing && !c.won && (!ballot || ballot.result === 'Lost' || (m.closureTally && c.blocked)) && <button className="outline" disabled={disabled || !c.canOpen} onClick={() => submit({ kind: 'open_closure_ballot', sequence: control.ballotSequence + 1n })}>Open closure ballot</button>}
        {ballot?.result === 'Voting' && !c.canFinalize && (!c.voted || m.closureTally) && <>
          <button className="outline" disabled={disabled || !c.canVote || c.voted?.approve === true} onClick={() => submit({ kind: 'vote_closure', sequence: ballot.sequence, approve: true })}>Vote YES to close</button>
          <button className="outline" disabled={disabled || !c.canVote || c.voted?.approve === false} onClick={() => submit({ kind: 'vote_closure', sequence: ballot.sequence, approve: false })}>{m.closureTally ? 'Object to closure' : 'Vote NO to closure'}</button>
          {!m.closureTally && !c.canVote && <p>Voting requires current eligibility. Standing choices resume when eligibility returns.</p>}
        </>}
        {ballot && c.canFinalize && <button className="outline" disabled={disabled} onClick={() => submit({ kind: 'finalize_closure_ballot', sequence: ballot.sequence })}>Finalize closure ballot</button>}
        {c.canRecover && <button className="primary" disabled={disabled} onClick={() => submit({ kind: 'recover_closure', transition: control.transition, batch: control.batch })}>Recover and close at cycle {String(pool.currentCycle)}</button>}
      </div>
    </section>
    {(payments.length > 0 || rebates.length > 0) && <section className="rollover-status" aria-label="Outstanding payments">
      <h3>Outstanding payments</h3>
      <p>Any wallet can submit delivery to the recorded recipient. A failed transfer remains reserved and can be retried.</p>
      {payments.map(l => <div className="operator-payment" id={`liability-${l.index}`} key={l.address}>
        <p><strong>{usdc(l.amount)}</strong> · Liability #{String(l.index)} · Destination <CopyAddress address={l.destination} label="payment destination" /></p>
        <button className="outline" disabled={disabled} onClick={() => submit({ kind: 'settle_withdrawal', index: l.index })}>Deliver payment</button>
      </div>)}
      {rebates.map(r => <div className="operator-payment" id={`rebate-${r.transition}`} key={r.address}>
        <p><strong>{usdc(r.amount)}</strong> · Cycle {String(r.cycle)} rebate · Cranker <CopyAddress address={r.cranker} label="rebate recipient" /></p>
        <button className="outline" disabled={disabled} onClick={() => submit({ kind: 'collect_rebate', transition: r.transition })}>Deliver rebate</button>
      </div>)}
    </section>}
  </>
}
