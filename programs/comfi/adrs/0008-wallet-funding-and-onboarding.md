# ADR 0008: Member Wallet Funding and Onboarding

## Status

[ADR 0012](0012-wallet-onboarding.md) supersedes the USDC enrollment incentive. The descriptions below document the prior reward flow. Member-paid SOL remains in effect.

Accepted — 2026-12-21. Revised under [ADR 0009](0009-execution-and-fee-payers.md).
This replaces pool-funded SOL enrollment budgets and automatic reserve top-ups
in the original decision. Sponsored enrollment is simplified to a one-time
member-to-pool association that pays a small USDC compensation reward while the
joining member fronts SOL network and account creation fees. See the
[backlog](../../../TASKLIST.md) for outstanding changes.

## Context and Problem Statement

Members contribute USDC and pay Solana network fees in SOL. A wallet can hold
enough USDC for a contribution and still lack the SOL to join. Members need to
know the shortfall before signing and be able to retry without changing their
contribution.

## Decision Drivers

Keep existing wallets usable, preserve member control over both assets and
keep conversion, liquidity and fee sponsorship outside pool operations.

## Considered Options

Pool-funded SOL enrollment budgets require the pool to hold SOL and coordinate a
separate fee payer. Embedding a swap in the contribution flow adds pricing,
approvals and recovery for partial completion. We choose wallet-managed SOL
balances with an explicit funding check for every member action (including the
first join), an optional one-time USDC-reward sponsored enrollment budget funded
in USDC, and standalone USDC ↔ SOL conversion inside user wallets.

## Decision Outcome

### Bring your own wallet

Connect a compatible external wallet without importing keys or creating a
ComFi wallet. The member reviews and signs each transaction in their selected
wallet. Copilot can advise and prepare drafts. Remove delegated execution
modes and ignore previously saved delegation settings.

This narrows the member fee-payer options in
[ADR 0005](0005-user-accounts-wallet-authority-and-social-verification.md).
Executing an already authorized [withdrawal ticket](0006-passkey-user-account-administration-and-withdrawal-tickets.md)
or cranking eligible work (whether via an open cranker or an automation's
internally registered keeper) grants no authority to sign as the member.

### Check funding before approval

1. Build the requested transaction for the selected wallet and network.
   Estimate the transaction fee and required account creation costs, including
   membership and token accounts when applicable. Show SOL balance, estimated
   debit, any required remaining balance, and the full USDC contribution and
   applicable USDC charges separately.
2. The joining wallet always fronts its own SOL transaction fees and account
   creation costs. Preserve admission, invitation, capacity and minimum deposit
   rules. Pool SOL enrollment budgets, separate fee payers, lamport allowances
   and reimbursement are retired. A pool may optionally fund a dedicated USDC
   enrollment reward budget; joining through it performs a one-time association
   binding the new member wallet to its sponsoring pool and pays a small fixed
   USDC reward to compensate setup costs. A zero-SOL wallet still requires SOL
   funding first.
3. If SOL is insufficient, show the exact estimated shortfall and the wallet
   address on the selected network. Offer cancellation and a balance recheck.
   Do not sign, initiate a swap, reduce the deposit or debit the pool.
4. On retry, refresh balances, eligibility, fees, account state and blockhash.
   Require fresh approval. Check any uncertain prior submission before resending.

### Wallet conversions

External wallet users manage SOL and USDC in their chosen wallet. Offer
USDC ↔ native SOL conversion as a standalone ComFi browser wallet feature,
available without selecting a pool. The user chooses the direction and amount.
Show the source, destination, full debit, fees, minimum received and expiration
before explicit approval. Refresh balances on confirmation. Completing a swap
never submits a pending pool action.

No exchange provider is selected here. If the wallet cannot pay the swap fee,
do not assume a gasless route exists. Always allow direct funding. Providers
must never use pool funds, deployment keys or standing access to member assets.

## Threat Model and Attack Mitigations

Reject wallet or network changes during review and invalid RPC estimates.
For standalone swaps, validate the actual transaction against the quoted mints,
input ceiling, destination, minimum output and expiry. Reject unexpected
transfers and delegate approvals. Changed terms require fresh consent.
Reconcile ambiguous submissions before retrying a conversion.

## Invariants and Properties

- The signing wallet fronts SOL for its own member actions, including member
  account creation. The pool holds no SOL budget.
- Sponsored enrollment pays at most one fixed USDC reward per member wallet,
  bound on-chain to its sponsoring pool, from a dedicated USDC budget that
  cannot touch member surplus or closure claims.
- The requested contribution remains intact. Pool actions have no swap or
  quote dependency; USDC ↔ SOL conversions stay confined to user wallets and
  provider automations.
- Paying fees never grants membership, voting or transfer authority.

## Consequences

Members must obtain SOL before their first transaction. A user can fund a
wallet independently and return to the same action. Pool availability does
not depend on a swap provider or enrollment service.

## Implementation References

- [Sponsored enrollment](../src/enrollment.rs) already implements the simplified
  one-time USDC-reward enrollment model (`fund_enrollment`, `cancel_enrollment`,
  `sponsored_join_pool`, `EnrollmentBudget`, and global `SponsoredEnrollment`
  member-to-pool association PDA), with the earlier pool SOL enrollment budgets
  and separate enrollment fee payers retired.
- The [sponsor API README](../../../services/sponsor-api/README.md) documents
  this one-time USDC-reward enrollment flow, while the
  [sponsor API service](../../../services/sponsor-api/src/index.ts) retains
  off-chain enrollment and capacity quote signing (`POST /v1/quotes/enrollment`,
  with on-chain quote verification unsupported).
- The [wallet](../../../apps/web/src/wallet.tsx) (via
  [reserve-flow.ts](../../../apps/web/src/reserve-flow.ts)) still includes the
  coupled [reserve quote flow](../../../apps/web/RESERVE.md); keeping cost
  estimation while removing the coupled conversion path from pool transactions
  and adding standalone USDC ↔ native SOL swaps in the ComFi browser wallet are
  tracked in the [backlog](../../../TASKLIST.md).
- The [old devnet deployments](../../../fixtures/devnet/README.md) remain
  obsolete. Use fresh accounts and matching IDLs.
