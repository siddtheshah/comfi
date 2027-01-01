import { useEffect, useRef } from 'react'
import { formatFundingAmount } from './membership'
import { formatSol, type Estimate } from './reserve'
import './reserve.css'

export type ReviewChoice = 'approve' | 'cancel' | 'recheck'
export type Review = {
  network: string
  setup?: import('./user-account').ProfileSetup
  action: Estimate
  rechecked?: boolean
  checking?: boolean
  resolve: (choice: ReviewChoice) => void
}

export function ReserveReview({ review }: { review: Review }) {
  const { action, resolve, rechecked, checking } = review
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    if (!node.open) node.showModal()
    return () => {
      if (node.open) node.close()
    }
  }, [])
  const low = action.shortfall > 0n
  const source = action.source?.toBase58()
  return (
    <dialog
      className="form-card reserve-review"
      ref={dialog}
      aria-labelledby="reserve-title"
      onCancel={event => {
        event.preventDefault()
        resolve('cancel')
      }}
    >
      <span className="eyebrow">PERSONAL WALLET · {review.network.toUpperCase()}</span>
      <h2 id="reserve-title">{low ? 'Add SOL to continue' : 'Review transaction'}</h2>
      {review.setup && <>
        <p>{review.setup.operation === 'create' ? 'Create profile' : 'Link to existing profile'}</p>
        <code>{review.setup.profile}</code>
        <p>Wallet to link</p>
        <code>{review.setup.wallet}</code>
        <p>Linking grants no pool membership, voting power or access to another wallet’s funds.</p>
      </>}
      <p>Action fee payer</p>
      <code>{action.wallet.toBase58()}</code>
      {source && (
        <>
          <p>Personal USDC account</p>
          <code>{source}</code>
        </>
      )}
      <dl>
        <dt>Wallet balance</dt><dd>{formatSol(action.balance)}</dd>
        <dt>Network fee</dt><dd>{formatSol(action.fee)}</dd>
        <dt>Account creation</dt><dd>{formatSol(action.rent)}</dd>
        <dt>Estimated SOL debit</dt><dd>{formatSol(action.cost)}</dd>
        <dt>Required remaining balance</dt><dd>{formatSol(action.floor)}</dd>
        {low && (
          <>
            <dt className="shortfall">SOL shortfall</dt>
            <dd className="shortfall">{formatSol(action.shortfall)}</dd>
          </>
        )}
        <dt>Contribution</dt><dd>{formatFundingAmount(action.contribution)}</dd>
        {action.enrollment > 0n && <><dt>Enrollment fee</dt><dd>{formatFundingAmount(action.enrollment)}</dd></>}
        <dt>Total USDC debit</dt><dd>{formatFundingAmount(action.contribution + action.enrollment)}</dd>
      </dl>
      {low ? (
        <p className="form-note" role="status">
          {rechecked && !checking ? `Balance rechecked: still short by ${formatSol(action.shortfall)}. ` : ''}
          Deposit at least {formatSol(action.shortfall)} to this wallet on {review.network.toUpperCase()} to cover estimated costs and keep the wallet rent-exempt, then recheck your balance. Your full contribution stays unchanged.
        </p>
      ) : rechecked ? (
        <p className="form-note" role="status">
          Balance rechecked. Sufficient SOL is available to approve this action.
        </p>
      ) : null}
      <div className="form-actions">
        <button type="button" className="ghost" onClick={() => resolve('cancel')}>Cancel</button>
        {low ? (
          <button type="button" className="primary" disabled={checking} onClick={() => resolve('recheck')}>
            {checking ? 'Rechecking…' : 'Recheck balance'}
          </button>
        ) : (
          <button type="button" className="primary" onClick={() => resolve('approve')}>{review.setup ? 'Approve profile link' : 'Approve action'}</button>
        )}
      </div>
    </dialog>
  )
}
