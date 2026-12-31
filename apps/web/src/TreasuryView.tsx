import { withdrawalHistory } from './withdrawal-history'
import { CopyAddress } from './CopyAddress'
import { useEffect, useState } from 'react'
import { Connection } from '@solana/web3.js'
import { fetchTreasury, type TreasurySnapshot, type VotingMember, type Withdrawal } from './governance'
import { formatExactUsdc as usdc, formatUsdc, type OnChainPool } from './solana'
import { useWallet } from './wallet'
import { PaymentDetails, RolloverStatus } from './RolloverStatus'
import './treasury.css'

// The program keeps one trillion index units per atomic USDC unit.
const BENEFIT_SCALE = 1_000_000_000_000n

type TreasuryLoad = { source: string } & ({ snapshot: TreasurySnapshot } | { error: string })

export function TreasuryView({ pool }: { pool: OnChainPool }) {
  const { address } = pool
  const { endpoint, programId, network } = useWallet()
  const source = `${network}:${endpoint}:${programId}:${address}`
  const [loaded, setLoaded] = useState<TreasuryLoad>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const connection = new Connection(endpoint, 'confirmed')
    let disposed = false
    let pending = false

    async function load() {
      if (pending) return
      pending = true
      try {
        const snapshot = await fetchTreasury(connection, programId, address)
        if (!disposed) setLoaded({ source, snapshot })
      } catch (failure) {
        if (!disposed) setLoaded({ source, error: failure instanceof Error ? failure.message : String(failure) })
      } finally {
        pending = false
      }
    }

    void load()
    const timer = setInterval(() => void load(), 10_000)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [address, attempt, endpoint, programId, source])

  const current = loaded?.source === source ? loaded : undefined
  const snapshot = current && 'snapshot' in current ? current.snapshot : undefined

  return <section className="treasury-view" aria-labelledby="treasury-heading">
    <div className="section-head compact">
      <div><h2 id="treasury-heading">Spends & treasury</h2><p>Confirmed on-chain amounts in USDC</p></div>
    </div>
    <FinancialAccounting pool={snapshot?.pool ?? pool} />
    {!current && <p role="status">Loading treasury…</p>}
    {current && 'error' in current && <div className="pool-error" role="alert">
      <p>Unable to load treasury. {current.error}</p>
      <button className="dark-button" onClick={() => { setLoaded(undefined); setAttempt(value => value + 1) }}>Retry</button>
    </div>}
    {snapshot && <TreasuryDetails snapshot={snapshot} />}
  </section>
}

function FinancialAccounting({ pool }: { pool: Pick<OnChainPool, 'metrics' | 'vault'> }) {
  const { metrics } = pool
  const spec = (label: string, value: bigint) => <div className="chain-spec"><small>{label}</small><strong>{formatUsdc(value)}</strong></div>

  return <section aria-labelledby="treasury-accounting">
    <h3 id="treasury-accounting">Financial accounting</h3>
    <p className="vault-address">Vault account <CopyAddress address={pool.vault} label="vault address" /></p>
    <div className="pool-chain-grid">
      {spec('Total conferred capital', metrics.totalConferredCapital)}
      {spec('Non-conferred capital / surplus', metrics.totalNonConferredCapital)}
      {spec('Escrowed surplus', metrics.totalEscrowedSurplus)}
      {spec('Settled capital', metrics.totalSettledCapital)}
    </div>
    <p className="accounting-note">Conferred capital tracks pool-owned funds. Non-conferred capital includes refundable surplus and unfunded deposits.</p>
    {metrics.hasSnapshottedClosure && <div className="pool-chain-grid">
      {spec('Closure vault basis', metrics.closingVaultBasis)}
      {spec('Closure non-conferred basis', metrics.closingNonConferredBasis)}
      {spec('Closure conferred capital', metrics.closingConferredPoolCapital)}
    </div>}
  </section>
}

function TreasuryDetails({ snapshot }: { snapshot: TreasurySnapshot }) {
  const { pool, members, withdrawals, limits, now } = snapshot
  const metrics = pool.metrics
  const membersByAddress = new Map(members.map(member => [member.address, member]))
  const isFunded = (member: VotingMember) => member.isFunded && member.fundedCycle === pool.currentCycle && member.depositedTotal >= pool.memberObligationAmountAtomic
  const pending = withdrawals.filter(request => request.status === 'Pending' && !metrics.isClosing)
  const outstanding = withdrawals.filter(request => request.status === 'Outstanding' && snapshot.operator?.liabilities.some(l => !l.paid && l.index === request.liabilityIndex))
  const staged = withdrawals.filter(request => request.status === 'Outstanding' && !outstanding.includes(request))
  const spent = withdrawals.filter(request => request.status === 'Spent')
  const failed = withdrawals.filter(request => request.status === 'FundingFailed' || request.status === 'PaymentFailed' || request.status === 'Cancelled' || (metrics.isClosing && request.status === 'Pending'))
  const rolling = Boolean(metrics.scanningWithdrawals || metrics.rolloverCursor || snapshot.progress?.active)
  const directByMember = new Map<string, bigint>()
  for (const request of spent) {
    if (!request.requiresProposal) directByMember.set(request.requester, (directByMember.get(request.requester) ?? 0n) + request.amount)
  }

  let restriction = ''
  if (metrics?.isClosing) restriction = 'The pool is closing and spending is disabled.'
  else if (now !== null && metrics.ballot.winningDeadline > 0n && now >= metrics.ballot.winningDeadline) restriction = 'Closure has priority. Capped spending is disabled.'
  else if (metrics?.isLocked) restriction = 'The pool is locked and spending is paused.'
  else if (rolling) restriction = 'Spending resumes after cycle rollover finishes.'
  else if (!pool.testingEnabled) {
    if (now === null) restriction = 'The RPC did not report the current cycle time.'
    else if (now >= pool.cycleStartedAt + pool.cycleDurationSeconds) restriction = 'The cycle is overdue. Spending resumes after rollover.'
  }

  return <>
    <RolloverStatus snapshot={snapshot} />
    <section aria-labelledby="treasury-limits">
      <h3 id="treasury-limits">Cycle {pool.currentCycle.toString()} spending limits</h3>
      {restriction && <p className="pool-warning">{restriction}</p>}
      {!limits.length && <p>No spender limits are authorized for this cycle.</p>}
      {limits.map(limit => {
        const member = membersByAddress.get(limit.member)
        const remaining = limit.cap > limit.spent ? limit.cap - limit.spent : 0n
        return <article className="treasury-record" key={limit.address}>
          <div className="treasury-record-heading">
            <strong>{member ? `${member.role} · ${member.status}` : 'Spender'}</strong>
            {member && <span className={`tag${isFunded(member) ? '' : ' warning'}`}>{isFunded(member) ? 'Funded' : 'Unfunded'}</span>}
          </div>
          <dl className="treasury-record-details">
            <div className="treasury-address"><dt>{member ? 'Member wallet' : 'Spender account'}</dt><dd><CopyAddress address={member?.wallet ?? limit.member} label="spender address" /></dd></div>
            <div><dt>Authorized cap</dt><dd>{usdc(limit.cap)}</dd></div>
            <div><dt>Spent under cap</dt><dd>{usdc(limit.spent)}</dd></div>
            <div><dt>Remaining under cap</dt><dd>{usdc(remaining)}</dd></div>
          </dl>
        </article>
      })}
    </section>

    <section aria-labelledby="treasury-pending">
      <h3 id="treasury-pending">Pending withdrawal requests</h3>
      {pending.length ? <p>The chain stores the justification hash for each request.</p> : <p>No withdrawal requests are pending.</p>}
      {pending.map(request => <RequestCard snapshot={snapshot} key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>

    {outstanding.length > 0 && <section><h3>Accepted withdrawals awaiting delivery</h3>
      {outstanding.map(request => <RequestCard snapshot={snapshot} key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>}
    {staged.length > 0 && <section><h3>{metrics.isClosing ? 'Discarded' : 'Staged'} requests</h3>
      {staged.map(request => <RequestCard snapshot={snapshot} key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>}
    {failed.length > 0 && <section aria-labelledby="treasury-failures">
      <h3 id="treasury-failures">Unpaid withdrawals</h3>
      {failed.map(request => <RequestCard snapshot={snapshot} key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>}
    <section aria-labelledby="treasury-history">
      <h3 id="treasury-history">Spend history</h3>
      {!spent.length && <p>No withdrawals have been paid.</p>}
      {spent.map(request => <RequestCard snapshot={snapshot} key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>

    <section aria-labelledby="treasury-benefits">
      <h3 id="treasury-benefits">Member benefit attribution</h3>
      <p>Capped withdrawals pay the requester directly. Capped member withdrawals allocate the accounting benefit to other funded members. Automation and governance-approved withdrawals share it across all funded members. Settled accounting benefit includes group spending.</p>
      {!members.length && <p>No member accounts are available.</p>}
      {members.map(member => {
        // Member images and the pool index are selected at the same committed slot.
        const delta = metrics && isFunded(member)
          && metrics.cumulativeBenefitPerMember > member.lastBenefitIndex
          ? metrics.cumulativeBenefitPerMember - member.lastBenefitIndex : 0n
        return <article className="treasury-record" key={member.address}>
          <dl className="treasury-record-details">
            <div className="treasury-address"><dt>Member wallet</dt><dd><CopyAddress address={member.wallet} label="member wallet address" /></dd></div>
            <div><dt>Direct capped withdrawals</dt><dd>{usdc(directByMember.get(member.address) ?? 0n)}</dd></div>
            <div><dt>Settled accounting benefit</dt><dd>{usdc(member.cumulativeBenefitReceived)}</dd></div>
            <div><dt>Unsettled group benefit</dt><dd>{metrics ? usdc(delta / BENEFIT_SCALE) : 'Unavailable'}</dd></div>
          </dl>
        </article>
      })}
    </section>
  </>
}

function RequestCard({ request, requester, snapshot }: { snapshot: TreasurySnapshot; request: Withdrawal; requester?: VotingMember }) {
  const spent = request.status === 'Spent'
  const authorization = request.requiresProposal ? 'Governance proposal' : 'Cycle limit'
  return <article className="treasury-record">
    <div className="treasury-record-heading">
      <strong>Request #{request.id.toString()} · {usdc(request.amount)}</strong>
      <span className={`tag${spent ? '' : ' warning'}`}>{spent ? 'Paid' : request.status === 'Pending' ? 'Pending' : 'Unpaid'}</span>
    </div>
    <dl className="treasury-record-details">
      <div><dt>Authorization</dt><dd>{authorization}</dd></div>
      <div className="treasury-address"><dt>{requester ? 'Requester wallet' : 'Requester account'}</dt><dd><CopyAddress address={requester?.wallet ?? request.requester} label="requester address" /></dd></div>
      <div className="treasury-address"><dt>Recipient USDC account</dt><dd><CopyAddress address={request.recipient} label="recipient account address" /></dd></div>
      {!spent && <div className="treasury-address"><dt>Justification hash</dt><dd>{request.justificationHash}</dd></div>}
      {spent && !request.requiresProposal && <div><dt>{requester ? 'Direct member benefit' : 'Direct payment'}</dt><dd>{usdc(request.amount)} paid to requester</dd></div>}
    </dl>
    <PaymentDetails snapshot={snapshot} request={request} />
    <WithdrawalCosts key={request.status} request={request} vault={snapshot.pool.vault} />
  </article>
}

function WithdrawalCosts({ request, vault }: { request: Withdrawal; vault: string }) {
  const { endpoint, programId } = useWallet()
  const [history, setHistory] = useState<Awaited<ReturnType<typeof withdrawalHistory>>>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const load = async () => {
    setBusy(true)
    setError('')
    try {
      setHistory(await withdrawalHistory(new Connection(endpoint, 'confirmed'), programId, request, vault))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return <div className="payment-details">
    <button className="text-button" disabled={busy} onClick={() => void load()}>{busy ? 'Reading fees…' : 'Check SOL fees and receipts'}</button>
    {error && <p role="alert">{error}</p>}
    {history && <>
      {([['Request', history.request], ['Delivery', history.rollover]] as const).map(([label, cost]) => cost &&
        <p key={label}>{label} transaction · {cost.fee.toLocaleString()} lamports in fees
          {cost.rent !== undefined && ` · ${cost.rent.toLocaleString()} lamports in request rent`}
          {' '}· Fee payer <CopyAddress address={cost.payer} label={`${label} fee payer`} />
          {' '}· Signature <CopyAddress address={cost.signature} label={`${label} transaction`} />
        </p>)}
      <p>Fees cover each entire transaction. The RPC lookup checks the 30 most recent request transactions. Missing receipts may be outside that history.</p>
    </>}
  </div>
}
