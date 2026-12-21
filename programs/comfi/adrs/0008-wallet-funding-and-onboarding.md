# ADR 0008: Member Wallet Funding and Onboarding

## Status

Accepted — 2026-12-21. Revised under [ADR 0009](0009-execution-and-fee-payers.md).
This replaces pool-sponsored joins and automatic reserve top-ups in the original
decision. See the [backlog](../../../TASKLIST.md) for outstanding changes.

## Context and Problem Statement

Members contribute USDC and pay Solana network fees in SOL. A wallet can hold
enough USDC for a contribution and still lack the SOL to join. Members need to
know the shortfall before signing and be able to retry without changing their
contribution.

## Decision Drivers

Keep existing wallets usable, preserve member control over both assets and
keep conversion, liquidity and fee sponsorship outside pool operations.

## Considered Options

Pool-sponsored enrollment requires a funded SOL budget and a separate payer.
Embedding a swap in the contribution flow adds pricing, approvals and recovery
for partial completion. We choose wallet-managed balances and an explicit
funding check for every member action, including the first join.

## Decision Outcome

### Bring your own wallet

Connect a compatible external wallet without importing keys or creating a
ComFi wallet. The member reviews and signs each transaction in their selected
wallet. Copilot can advise and prepare drafts. Remove delegated execution
modes and ignore previously saved delegation settings.

This narrows the member fee-payer options in
[ADR 0005](0005-user-accounts-wallet-authority-and-social-verification.md).
Executing an already authorized [withdrawal ticket](0006-passkey-user-account-administration-and-withdrawal-tickets.md)
or cranking eligible work grants no authority to sign as the member.

### Check funding before approval

1. Build the requested transaction for the selected wallet and network.
   Estimate the transaction fee and required account creation costs, including
   membership and token accounts when applicable. Show SOL balance, estimated
   debit, any required remaining balance, and the full USDC contribution and
   applicable USDC charges separately.
2. The joining wallet funds its own enrollment. Preserve admission, invitation,
   capacity and minimum deposit rules. Retire sponsored slots, fee allowances,
   enrollment quotes and reimbursement. A zero-SOL join requires funding first.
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

- The signing wallet pays for its own member actions. The pool holds no
  enrollment SOL budget.
- The requested contribution remains intact. Pool actions have no swap or
  quote dependency.
- Paying fees never grants membership, voting or transfer authority.

## Consequences

Members must obtain SOL before their first transaction. A user can fund a
wallet independently and return to the same action. Pool availability does
not depend on a swap provider or enrollment service.

## Implementation References

The current [enrollment program](../src/enrollment.rs) and
[sponsor API](../../../services/sponsor-api/README.md) still support the earlier
model. The [wallet](../../../apps/web/src/wallet.tsx) currently includes a
[reserve quote flow](../../../apps/web/RESERVE.md). Retain cost estimation and
remove the coupled conversion path. The [old devnet deployments](../../../fixtures/devnet/README.md)
remain obsolete. Use fresh accounts and matching IDLs.
