import { useEffect, useState } from 'react'
import { Connection } from '@solana/web3.js'
import { fetchTreasury, type TreasurySnapshot, type VotingMember, type Withdrawal } from './governance'
import { useWallet } from './wallet'
import './treasury.css'

// The program keeps one trillion index units per atomic USDC unit.
const BENEFIT_SCALE = 1_000_000_000_000n

function usdc(amount: bigint) {
  const whole = (amount / 1_000_000n).toLocaleString('en-US')
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')
  return `$${whole}.${fraction}`
}

type TreasuryLoad = { source: string } & ({ snapshot: TreasurySnapshot } | { error: string })

export function TreasuryView({ address }: { address: string }) {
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

  return <section className="treasury-view" aria-labelledby="treasury-heading">
    <div className="section-head compact">
      <div><h2 id="treasury-heading">Spends & treasury</h2><p>Confirmed on-chain amounts in USDC</p></div>
    </div>
    {!current && <p role="status">Loading treasury…</p>}
    {current && 'error' in current && <div className="pool-error" role="alert">
      <p>Unable to load treasury. {current.error}</p>
      <button className="dark-button" onClick={() => { setLoaded(undefined); setAttempt(value => value + 1) }}>Retry</button>
    </div>}
    {current && 'snapshot' in current && <TreasuryDetails snapshot={current.snapshot} />}
  </section>
}

function TreasuryDetails({ snapshot }: { snapshot: TreasurySnapshot }) {
  const { pool, members, withdrawals, limits, now } = snapshot
  const metrics = pool.metrics
  const membersByAddress = new Map(members.map(member => [member.address, member]))
  const isFunded = (member: VotingMember) => member.isFunded && member.fundedCycle === pool.currentCycle && member.depositedTotal >= pool.memberObligationAmountAtomic
  const pending = withdrawals.filter(request => request.status === 'Pending')
  const spent = withdrawals.filter(request => request.status === 'Spent')
  const directByMember = new Map<string, bigint>()
  for (const request of spent) {
    if (!request.requiresProposal) directByMember.set(request.requester, (directByMember.get(request.requester) ?? 0n) + request.amount)
  }

  let restriction = ''
  if (metrics?.isClosing) restriction = 'The pool is closing and spending is disabled.'
  else if (metrics?.isLocked) restriction = 'The pool is locked and spending is paused.'
  else if (!pool.testingEnabled) {
    if (metrics?.rolloverCursor) restriction = 'Spending resumes after cycle rollover finishes.'
    else if (now === null) restriction = 'The RPC did not report the current cycle time.'
    else if (now >= pool.cycleStartedAt + pool.cycleDurationSeconds) restriction = 'The cycle is overdue. Spending resumes after rollover.'
  }

  return <>
    <section aria-labelledby="treasury-limits">
      <h3 id="treasury-limits">Cycle {pool.currentCycle.toString()} spending limits</h3>
      {restriction && <p className="pool-warning">{restriction}</p>}
      {!limits.length && <p>No spender limits are authorized for this cycle.</p>}
      {limits.map(limit => {
        const member = membersByAddress.get(limit.member)
        const remaining = limit.cap > limit.spent ? limit.cap - limit.spent : 0n
        return <article className="treasury-record" key={limit.address}>
          <div className="treasury-record-heading">
            <strong>{member ? `${member.role} · ${member.status}` : 'Member record unavailable'}</strong>
            {member && <span className={`tag${isFunded(member) ? '' : ' warning'}`}>{isFunded(member) ? 'Funded' : 'Unfunded'}</span>}
          </div>
          <dl className="treasury-record-details">
            <div className="treasury-address"><dt>{member ? 'Member wallet' : 'Member account'}</dt><dd>{member?.wallet ?? limit.member}</dd></div>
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
      {pending.map(request => <RequestCard key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>

    <section aria-labelledby="treasury-history">
      <h3 id="treasury-history">Spend history</h3>
      {!spent.length && <p>No withdrawals have been paid.</p>}
      {spent.map(request => <RequestCard key={request.address} request={request} requester={membersByAddress.get(request.requester)} />)}
    </section>

    <section aria-labelledby="treasury-benefits">
      <h3 id="treasury-benefits">Member benefit attribution</h3>
      <p>Capped withdrawals pay the requester directly and allocate the accounting benefit to other funded members. Governance-approved withdrawals allocate the accounting benefit to all funded members. Settled accounting benefit includes group spending and sponsored action charges.</p>
      {!members.length && <p>No member accounts are available.</p>}
      {members.map(member => {
        // During rollover, some members have moved into the next cycle and their
        // remaining index delta cannot be interpreted from the current pool cycle.
        const delta = metrics && !metrics.rolloverCursor && isFunded(member)
          && metrics.cumulativeBenefitPerMember > member.lastBenefitIndex
          ? metrics.cumulativeBenefitPerMember - member.lastBenefitIndex : 0n
        return <article className="treasury-record" key={member.address}>
          <dl className="treasury-record-details">
            <div className="treasury-address"><dt>Member wallet</dt><dd>{member.wallet}</dd></div>
            <div><dt>Direct capped withdrawals</dt><dd>{usdc(directByMember.get(member.address) ?? 0n)}</dd></div>
            <div><dt>Settled accounting benefit</dt><dd>{usdc(member.cumulativeBenefitReceived)}</dd></div>
            <div><dt>Unsettled group benefit</dt><dd>{metrics && !metrics.rolloverCursor ? usdc(delta / BENEFIT_SCALE) : 'Unavailable'}</dd></div>
          </dl>
        </article>
      })}
    </section>
  </>
}

function RequestCard({ request, requester }: { request: Withdrawal; requester?: VotingMember }) {
  const spent = request.status === 'Spent'
  const authorization = request.requiresProposal ? 'Governance proposal' : 'Cycle limit'
  return <article className="treasury-record">
    <div className="treasury-record-heading">
      <strong>Request #{request.id.toString()} · {usdc(request.amount)}</strong>
      <span className={`tag${spent ? '' : ' warning'}`}>{spent ? 'Paid' : 'Pending'}</span>
    </div>
    <dl className="treasury-record-details">
      <div><dt>Authorization</dt><dd>{authorization}</dd></div>
      <div className="treasury-address"><dt>{requester ? 'Requester wallet' : 'Requester member account'}</dt><dd>{requester?.wallet ?? request.requester}</dd></div>
      <div className="treasury-address"><dt>Recipient USDC account</dt><dd>{request.recipient}</dd></div>
      {!spent && <div className="treasury-address"><dt>Justification hash</dt><dd>{request.justificationHash}</dd></div>}
      {spent && !request.requiresProposal && <div><dt>Direct member benefit</dt><dd>{usdc(request.amount)} paid to requester</dd></div>}
    </dl>
  </article>
}
