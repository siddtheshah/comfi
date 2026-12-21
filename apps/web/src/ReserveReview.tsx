import { useEffect, useRef, useState } from 'react'
import { formatFundingAmount } from './membership'
import type { Estimate, prepareSwap } from './reserve'
import './reserve.css'

type Preferences = { percent: string; target: string }
export type Review = {
  network: string
  action: Estimate
  preferences: Preferences
  quote?: ReturnType<typeof prepareSwap> & { fee: bigint; source: string }
  confirmed?: boolean
  resolve: (choice: Preferences | 'approve' | 'cancel') => void
}

function sol(amount: bigint) {
  return (amount / 1_000_000_000n).toString() + '.' + (amount % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '').padEnd(2, '0') + ' SOL'
}

export function ReserveReview({ review }: { review: Review }) {
  const { action, quote, resolve, confirmed } = review
  const [percent, setPercent] = useState(review.preferences.percent)
  const [target, setTarget] = useState(review.preferences.target)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const low = action.balance < action.required
  const offer = low && !confirmed && !quote && Boolean(import.meta.env.VITE_RESERVE_QUOTE_URL)
  const source = quote?.source ?? action.source?.toBase58()
  return <dialog className="form-card reserve-review" ref={dialog} aria-labelledby="reserve-title"
    onCancel={event => { event.preventDefault(); resolve('cancel') }}>
    <span className="eyebrow">PERSONAL WALLET · {review.network.toUpperCase()}</span>
    <h2 id="reserve-title">{quote ? 'Review SOL top-up' : low ? 'Add SOL to continue' : 'Review transaction'}</h2>
    <p>{quote ? 'SOL recipient and action fee payer' : 'Action fee payer'}</p>
    <code>{action.wallet.toBase58()}</code>
    {source && <><p>Personal USDC account</p><code>{source}</code></>}
    <dl>
      <dt>Wallet balance</dt><dd>{sol(action.balance)}</dd>
      <dt>Network fee</dt><dd>{sol(action.fee)}</dd>
      <dt>Account creation</dt><dd>{sol(action.rent)}</dd>
      {action.transfer > 0n && <><dt>Vault funding</dt><dd>{sol(action.transfer)}</dd></>}
      <dt>Estimated SOL debit</dt><dd>{sol(action.cost)}</dd>
      <dt>Contribution</dt><dd>{formatFundingAmount(action.contribution)}</dd>
      {action.enrollment > 0n && <><dt>Enrollment fee</dt><dd>{formatFundingAmount(action.enrollment)}</dd></>}
      {quote && <><dt>Additional swap</dt><dd>{formatFundingAmount(quote.input)}</dd>
        <dt>Provider pays fee</dt><dd>{sol(quote.fee)}</dd>
        <dt>Minimum received</dt><dd>{sol(quote.output)}</dd></>}
      <dt>Total USDC debit</dt><dd>{formatFundingAmount(action.contribution + action.enrollment + (quote?.input ?? 0n))}</dd>
    </dl>
    {confirmed && <p className="form-note">Top-up confirmed. The SOL stays in your wallet if you cancel this action.</p>}
    {quote ? <p className="form-note">Approve only the swap now. You’ll review the action separately. Quote expires at {new Date(quote.expiresAt).toLocaleTimeString()}.</p>
      : low && <p className="form-note">Deposit {sol(action.required - action.balance)} directly to cover costs and keep the wallet rent-exempt.
        {offer ? ' Or request a gasless swap from personal USDC.' : ' No further swap available.'}</p>}
    {offer && <div className="two-fields">
      {action.contribution > 0n ? <label>Contribution cap (%)<input inputMode="decimal" value={percent} onChange={e => setPercent(e.target.value)} /></label>
        : <p>Swap limit<br/>1 USDC</p>}
      <label>Reserve after fees (SOL)<input inputMode="decimal" value={target} onChange={e => setTarget(e.target.value)} /></label>
    </div>}
    <div className="form-actions">
      <button className="ghost" onClick={() => resolve('cancel')}>Cancel</button>
      {offer && <button className="primary" onClick={() => resolve({ percent, target })}>Get quote</button>}
      {(quote || !low) && <button className="primary" onClick={() => resolve('approve')}>{quote ? 'Approve swap' : 'Approve action'}</button>}
    </div>
  </dialog>
}
