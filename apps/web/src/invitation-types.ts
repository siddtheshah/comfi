import type { SolanaNetwork } from './network.ts'

export type AdmissionMode = 'InviteVouched' | 'Open'

export interface CreatePoolModalParams {
  name: string
  admissionMode: AdmissionMode
  memberObligationAmount: number // in USDC
  minimumDeposit: number // in USDC
  cycleDurationDays: number // in days
  memberCap: number
  voteThresholdBps: number // basis points, e.g. 5001 = 50.01%
  minQuorumMembers: number
  autoCloseCyclesThreshold: number
  executionMode: 'on_deadline' | 'threshold_met'
}

export type InvitationStatus =
  | 'pending_submission'
  | 'wallet_submitted'
  | 'proposal_queued'
  | 'proposal_voting'
  | 'proposal_executable'
  | 'proposal_waiting'
  | 'proposal_rejected'
  | 'admitted'
  | 'revoked'
  | 'expired'
  | 'legacy'

export interface InvitationPayload {
  inviteId: string
  network?: SolanaNetwork
  programId?: string
  genesisHash?: string
  poolAddress: string
  poolName: string
  inviterAddress: string
  inviterName?: string
  admissionMode: AdmissionMode
  memberObligationAmount?: string
  cycleDurationDays?: number
  createdAt: string
  expiresAt: string
  note?: string
}

export interface InvitationRecord extends InvitationPayload {
  candidateWallet?: string
  candidateName?: string
  status: InvitationStatus
  submittedAt?: string
  proposalId?: string
  proposalAddress?: string
  shareUrl: string
  emailMessage: string
  ownerKey?: string
  pendingProposal?: { address: string; signature: string; expiry: number }
}
