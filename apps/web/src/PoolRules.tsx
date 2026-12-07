import { CopyAddress } from './CopyAddress'
import type { ReactNode } from 'react'
import { formatExactUsdc, type ExecutionMode, type OnChainPool, type PoolMetrics } from './solana'

const percent = (bps: number) => `${(bps / 100).toFixed(2)}%`
const cycles = (count: bigint) => `${count} ${count === 1n ? 'cycle' : 'cycles'}`
const admission = (mode: PoolMetrics['admissionMode']) => mode === 'InviteVouched' ? 'Vouched invitation' : 'Open'
const autoClose = (count: bigint) => count === 0n ? 'Disabled' : cycles(count)
const execution = (mode: ExecutionMode) => mode === 'threshold_met' ? 'Threshold or deadline' : 'At deadline'
const deadline = (count: bigint, mode: ExecutionMode) => `${cycles(count)} · ${execution(mode)}`

function duration(seconds: bigint) {
  for (const [unit, size] of [['day', 86400n], ['hour', 3600n], ['minute', 60n]] as const) {
    if (seconds >= size && seconds % size === 0n) {
      const count = seconds / size
      return `${count} ${unit}${count === 1n ? '' : 's'}`
    }
  }
  return `${seconds} ${seconds === 1n ? 'second' : 'seconds'}`
}

export function PoolRules({ pool }: { pool: OnChainPool }) {
  const { metrics, hasPendingConfig } = pool
  const spec = (label: string, value: ReactNode, pending?: string) => (
    <div className="chain-spec">
      <small>{label}</small>
      <strong>{value}</strong>
      {hasPendingConfig && pending !== undefined && pending !== value && <span className="pending-rule">Pending: {pending}</span>}
    </div>
  )

  return <section className="pool-rules pool-metrics" aria-labelledby="pool-rules-heading">
    <div className="section-head compact"><h2 id="pool-rules-heading">Pool rules</h2></div>
    {hasPendingConfig && <p role="status">Pending changes take effect after cycle rollover.</p>}
    {!metrics && <p role="status">Some rules are unavailable in this legacy pool layout.</p>}

    <h3>Membership &amp; contributions</h3>
    <div className="pool-chain-grid">
      {spec('Creator', <CopyAddress address={pool.creator} label="creator address" short={6} />)}
      {spec('Member capacity', pool.memberCap.toString())}
      {metrics && spec('Admission mode', admission(metrics.admissionMode), metrics.pendingAdmissionMode === null ? undefined : admission(metrics.pendingAdmissionMode))}
      {spec('Minimum deposit', formatExactUsdc(pool.minimumDepositAtomic))}
      {spec('Member obligation per cycle', formatExactUsdc(pool.memberObligationAmountAtomic), formatExactUsdc(pool.pendingMemberObligationAmountAtomic))}
      {spec('Cycle duration', duration(pool.cycleDurationSeconds), duration(pool.pendingCycleDurationSeconds))}
    </div>
    {metrics?.admissionMode === 'InviteVouched' && <p>New members need a vouched invitation and an approved admission proposal.</p>}

    <h3>Voting &amp; execution</h3>
    <div className="pool-chain-grid">
      {spec('Voting threshold', percent(pool.voteThreshold), percent(pool.pendingVoteThreshold))}
      {metrics && spec('Voting maturation', `${cycles(metrics.votingMaturationCycles)} funded in a row`, metrics.pendingVotingMaturationCycles === null ? undefined : `${cycles(metrics.pendingVotingMaturationCycles)} funded in a row`)}
      {spec('Voting period', duration(pool.votingPeriodSeconds))}
      {spec('Execution timelock', duration(pool.timelockSeconds))}
      {metrics && spec('Proposal execution delay', cycles(metrics.proposalExecutionDelayCycles), metrics.pendingProposalExecutionDelayCycles === null ? undefined : cycles(metrics.pendingProposalExecutionDelayCycles))}
    </div>
    <p>Spender limits, automation attachments, configuration changes, and evictions require at least 66.67%. Pool closure, withdrawals, and admissions require at least 50.01%. A higher configured threshold takes precedence.</p>

    <h3>Proposal deadlines &amp; execution modes</h3>
    <div className="pool-chain-grid">
      {spec('Spender limits & automation', deadline(pool.spenderLimitDeadlineCycles, pool.spenderLimitExecutionMode), deadline(pool.pendingSpenderLimitDeadlineCycles, pool.pendingSpenderLimitExecutionMode))}
      {spec('Withdrawals & admissions', deadline(pool.withdrawalDeadlineCycles || 1n, pool.withdrawalExecutionMode), deadline(pool.pendingWithdrawalDeadlineCycles || 1n, pool.pendingWithdrawalExecutionMode))}
      {spec('Configuration changes', deadline(pool.configModificationDeadlineCycles, pool.configModificationExecutionMode), deadline(pool.pendingConfigModificationDeadlineCycles, pool.pendingConfigModificationExecutionMode))}
      {metrics && spec('Eviction', deadline(metrics.evictionDeadlineCycles || pool.withdrawalDeadlineCycles, metrics.evictionExecutionMode), deadline(metrics.pendingEvictionDeadlineCycles || pool.pendingWithdrawalDeadlineCycles, metrics.pendingEvictionExecutionMode))}
      {metrics && spec('Pool closure', deadline(metrics.closeDeadlineCycles, metrics.closeExecutionMode))}
    </div>

    {metrics && <>
      <h3>Quorum &amp; automatic closure</h3>
      <div className="pool-chain-grid">
        {spec('Minimum funded members', metrics.minQuorumMembers.toString(), metrics.pendingMinQuorumMembers.toString())}
        {spec('Minimum funded participation', percent(metrics.minQuorumBps), percent(metrics.pendingMinQuorumBps))}
        {spec('Auto-close after consecutive locked cycles', autoClose(metrics.autoCloseCyclesThreshold), autoClose(metrics.pendingAutoCloseCyclesThreshold))}
      </div>
      <p>Both quorum minimums must be met when the cycle is evaluated to avoid a lock.</p>
    </>}

    <h3>Sponsored actions</h3>
    <div className="pool-chain-grid">
      {spec('Allowance per member per cycle', formatExactUsdc(pool.actionAllowancePerCycle))}
      {spec('Maximum charge per action', formatExactUsdc(pool.maxSponsoredActionCharge))}
    </div>
    {pool.testingEnabled && <p>Testing mode is enabled.</p>}
  </section>
}
