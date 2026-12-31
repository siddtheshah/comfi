import { proposalEligibility, standaloneProof, type GovernanceSnapshot } from './governance.ts'
import type { InvitationRecord } from './invitation-types.ts'

export function invitationGovernance(record: InvitationRecord, snapshot: GovernanceSnapshot) {
  if (record.poolAddress !== snapshot.pool.address) throw new Error('Invitation belongs to another pool.')
  if (!record.candidateWallet) return { status: record.status } as const

  const member = snapshot.members.find(item => item.wallet === record.candidateWallet)
  if (record.admissionMode === 'Open') {
    return { status: member?.status === 'Active' ? 'admitted' : 'wallet_submitted' } as const
  }

  const inviter = snapshot.members.find(item => item.wallet === record.inviterAddress)
  const proposal = snapshot.proposals.find(item =>
    item.proposer === inviter?.address && item.action.kind === 'AdmitMember' &&
    item.action.vouchedBy === record.inviterAddress && item.action.candidateWallet === record.candidateWallet &&
    (record.proposalAddress ? item.address === record.proposalAddress : item.state !== 'Rejected' || item.address === record.pendingProposal?.address)
  )
  if (member?.status === 'Active') return { status: 'admitted', proposal } as const
  if (proposal) {
    const eligibility = proposalEligibility(snapshot.pool, proposal, snapshot.now, snapshot.cycleElectorates?.[proposal.deadlineCycle.toString()])
    const proof = eligibility.canExecute ? standaloneProof(snapshot, proposal) : undefined
    const executionBlocker = eligibility.status !== 'Executable' ? undefined
      : member ? 'This wallet already has a membership record.'
      : inviter?.status !== 'Active' ? 'The inviter must be an active member.'
      : snapshot.pool.memberCount >= snapshot.pool.memberCap ? 'The pool has reached member capacity.'
      : snapshot.pool.metrics?.isClosing ? 'The pool is closing.'
      : snapshot.pool.metrics?.isLocked ? 'The pool is locked.'
      : !eligibility.cycleCurrent ? 'The pool needs to roll over to the next cycle.'
      : !eligibility.canExecute ? 'Waiting for the proposal’s execution delay.'
      : typeof proof === 'string' ? proof
      : undefined
    const status = eligibility.status === 'Executed' ? 'admitted'
      : eligibility.status === 'Rejected' ? 'proposal_rejected'
      : eligibility.status === 'Executable' ? executionBlocker ? 'proposal_waiting' : 'proposal_executable'
      : eligibility.status === 'Open' ? 'proposal_voting'
      : 'proposal_queued'
    return { status, proposal, executionBlocker } as const
  }
  return { status: 'wallet_submitted', existingMember: Boolean(member) } as const
}
