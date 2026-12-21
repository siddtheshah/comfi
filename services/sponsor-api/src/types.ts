/** Atomic native-USDC units (six decimal places), represented as a decimal string. */
export type AtomicUsdc = string;

export type EnrollmentOperation = "join_pool" | "increase_member_cap";

export interface PoolSponsorPolicy {
  pool: string;
  treasuryUsdcAccount: string;
  /** The Pool PDA's current sponsored-enrollment capacity. */
  sponsoredEnrollmentSlots: number;
  memberCap: number;
  currentMemberCount: number;
  /** Minimum native-USDC deposit needed when no approved invitation is supplied. */
  minimumJoinDepositAtomic: AtomicUsdc;
}

export interface JoinEnrollmentQuoteRequest {
  operation: "join_pool";
  pool: string;
  member: string;
  /** A verified invitation identifier, if joining without the minimum deposit. */
  invitationId?: string;
  proposedDepositAtomic: AtomicUsdc;
  createUsdcAta: boolean;
}

export interface CapacityEnrollmentQuoteRequest {
  operation: "increase_member_cap";
  pool: string;
  requestedMemberCap: number;
  additionalSponsoredSlots: number;
}

export type EnrollmentQuoteRequest =
  | JoinEnrollmentQuoteRequest
  | CapacityEnrollmentQuoteRequest;

export interface QuoteBase {
  quoteId: string;
  version: 1;
  chain: "solana";
  programId: string;
  treasuryUsdcAccount: string;
  issuedAt: string;
  expiresAt: string;
  signer: string;
}

export interface JoinEnrollmentQuote extends QuoteBase {
  type: "enrollment";
  operation: "join_pool";
  pool: string;
  member: string;
  createUsdcAta: boolean;
  minimumDepositAtomic: AtomicUsdc;
  invitationId?: string;
}

export interface CapacityEnrollmentQuote extends QuoteBase {
  type: "enrollment";
  operation: "increase_member_cap";
  pool: string;
  requestedMemberCap: number;
  additionalSponsoredSlots: number;
  enrollmentFeeAtomic: AtomicUsdc;
}

export type Quote = JoinEnrollmentQuote | CapacityEnrollmentQuote;

export interface SignedQuote<T extends Quote = Quote> {
  quote: T;
  /** Detached signature over the canonical quote payload. */
  signature: string;
}

export interface QuoteSigner {
  readonly publicKey: string;
  sign(canonicalPayload: Uint8Array): Promise<string>;
  verify?(canonicalPayload: Uint8Array, signature: string): Promise<boolean>;
}

export interface SponsorPolicyRepository {
  getPool(pool: string): Promise<PoolSponsorPolicy | undefined>;
  isInvitationApproved?(pool: string, invitationId: string, member: string): Promise<boolean>;
}

export interface EnrollmentPricing {
  quoteCapacityIncrease(input: {
    currentMemberCap: number;
    requestedMemberCap: number;
    additionalSponsoredSlots: number;
  }): AtomicUsdc;
}

export interface SponsorServiceOptions {
  programId: string;
  signer: QuoteSigner;
  policies: SponsorPolicyRepository;
  enrollmentPricing: EnrollmentPricing;
  quoteTtlSeconds?: number;
  now?: () => Date;
  nextQuoteId?: () => string;
}

export class SponsorError extends Error {
  constructor(
    public readonly code:
      | "INVALID_REQUEST"
      | "POOL_NOT_FOUND"
      | "POLICY_DENIED"
      | "INVITATION_NOT_APPROVED",
    message: string,
  ) {
    super(message);
    this.name = "SponsorError";
  }
}
