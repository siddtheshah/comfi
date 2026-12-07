import { CopyAddress } from './CopyAddress'
import { useState } from 'react'
import type { InvitationStatus } from './invitation-types'
import type { useInvitations } from './useInvitations'

const labels: Record<InvitationStatus, string> = {
  pending_submission: 'Pending recipient',
  wallet_submitted: 'Wallet submitted',
  proposal_queued: 'Proposal queued',
  proposal_voting: 'Voting open',
  proposal_waiting: 'Approved · awaiting execution',
  proposal_executable: 'Ready to admit',
  proposal_rejected: 'Proposal rejected',
  admitted: 'Admitted',
  revoked: 'Revoked',
  expired: 'Expired',
  legacy: 'New link required',
}

export function InviteTrackingCard({ poolAddress, onboarding, onOpenInviteModal }: {
  poolAddress: string
  onboarding: ReturnType<typeof useInvitations>
  onOpenInviteModal?: () => void
}) {
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const invitations = onboarding.invitations.filter(item => item.record.poolAddress === poolAddress)
    .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))

  async function act(id: string, operation: () => Promise<unknown>, success?: string) {
    setBusy(id)
    setError('')
    setNotice('')
    try {
      await operation()
      if (success) setNotice(success)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy('')
    }
  }

  return <section className="invite-tracking-card" data-testid="invite-tracking-card">
    <div className="tracking-header">
      <h2>Onboarding</h2>
      {onOpenInviteModal && <button type="button" className="primary-small" data-testid="open-invite-modal-btn" onClick={onOpenInviteModal}>＋ Invite Member</button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="wallet-alert error" role="alert">{error}</p>}
    {invitations.length === 0 && <p data-testid="empty-invitations">No invitations from this wallet for this pool.</p>}
    <div className="invitations-list">
      {invitations.map(({ record, error: trackingError, executionBlocker }) => {
        const { inviteId, status, candidateName, candidateWallet, proposalId, proposalAddress } = record
        return <article className="invitation-item-card" key={inviteId} data-testid={`invite-item-${inviteId}`}>
          <div className="invite-item-main">
            <div className="invite-item-head">
              <strong>{candidateName || 'Prospective member'}</strong>
              <span className="status-badge">{labels[status]}</span>
            </div>
            <div className="invite-meta-row">
              <span>{new Date(record.createdAt).toLocaleDateString()}</span>
              {candidateWallet && <CopyAddress address={candidateWallet} label="candidate wallet address" short={6} />}
              {proposalId && <span>AdmitMember #{proposalId} {proposalAddress && <CopyAddress address={proposalAddress} label="admission proposal address" short={6} />}</span>}
            </div>
            {executionBlocker && <small>{executionBlocker}</small>}
            {status === 'legacy' && <small>Create a new invitation to enable wallet submissions.</small>}
            {trackingError && <p className="wallet-alert error" role="alert">{trackingError}</p>}
          </div>
          <div className="invite-item-actions">
            {status === 'pending_submission' && <>
              <button type="button" className="btn-tiny" data-testid="tracking-copy-link" disabled={Boolean(busy)} onClick={() => void act(inviteId, () => navigator.clipboard.writeText(record.shareUrl), 'Invitation link copied.')}>Copy Link</button>
              <button type="button" className="btn-tiny btn-danger-tiny" data-testid="revoke-invite-btn" disabled={Boolean(busy)} onClick={() => void act(inviteId, () => onboarding.revoke(record))}>Revoke</button>
            </>}
            {status === 'wallet_submitted' && trackingError && <button type="button" className="btn-tiny" onClick={() => onboarding.retry(inviteId)}>Retry proposal</button>}
            {status === 'proposal_executable' && <button type="button" className="btn-tiny btn-execute" data-testid="execute-admit-btn" disabled={Boolean(busy)} onClick={() => void act(inviteId, () => onboarding.execute(inviteId))}>{busy === inviteId ? 'Confirming…' : 'Execute Admission'}</button>}
          </div>
        </article>
      })}
    </div>
  </section>
}
