import { CopyAddress } from './CopyAddress'
import { useEffect, useState } from 'react'
import { Connection } from '@solana/web3.js'
import { fetchDepositHistory, type DepositEvent } from './deposit-history'
import { formatFundingAmount } from './membership'

export function DepositHistory({ endpoint, programId, pool, vault }: {
  endpoint: string
  programId: string
  pool: string
  vault: string
}) {
  const [events, setEvents] = useState<DepositEvent[]>([])
  const [unavailable, setUnavailable] = useState(0)
  const [next, setNext] = useState<string>()
  const [before, setBefore] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let disposed = false
    const load = async () => {
      try {
        const result = await fetchDepositHistory(new Connection(endpoint, 'confirmed'), programId, pool, vault, before)
        if (disposed) return
        setEvents(current => [...current, ...result.events])
        setUnavailable(current => current + result.unavailable)
        setNext(result.before)
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (!disposed) setLoading(false)
      }
    }
    void load()
    return () => { disposed = true }
  }, [endpoint, programId, pool, vault, before, retry])

  return (
    <section className="audit-timeline" aria-label="Deposits">
      <h4>Deposits</h4>
      {events.map(event => (
        <article key={event.id} className="audit-event-card" data-testid="deposit-event">
          <div className="audit-event-header">
            <strong>{event.kind}</strong>
            <span>{formatFundingAmount(event.amount)}</span>
          </div>
          <p>Wallet <CopyAddress address={event.wallet} label="deposit wallet address" short={4} /></p>
          <p>
            {event.blockTime !== null && <time dateTime={new Date(event.blockTime * 1000).toISOString()}>{new Date(event.blockTime * 1000).toLocaleString()}</time>}
            {event.blockTime !== null && ' · '}
            Transaction <code title={event.signature}>{event.signature.slice(0, 8)}…{event.signature.slice(-8)}</code>
          </p>
        </article>
      ))}
      {loading && <p role="status">Loading deposit history…</p>}
      {!loading && !error && events.length === 0 && (
        <p>{next ? 'No deposits in the transactions checked so far.' : 'No deposits found in available transaction history.'}</p>
      )}
      {unavailable > 0 && <p>{unavailable} transaction{unavailable === 1 ? ' was' : 's were'} unavailable from this RPC.</p>}
      {error && <p role="alert">{error}</p>}
      {error && (
        <button className="outline" disabled={loading} onClick={() => {
          setError('')
          setLoading(true)
          setRetry(value => value + 1)
        }}>Retry deposit history</button>
      )}
      {next && !error && (
        <button className="outline" disabled={loading} onClick={() => {
          setLoading(true)
          setBefore(next)
        }}>Load earlier transactions</button>
      )}
    </section>
  )
}
