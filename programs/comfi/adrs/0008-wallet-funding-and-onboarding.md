# ADR 0008: Member Wallet Funding and Sponsored Pool Onboarding

## Status

Accepted — 2026-12-21. Implementation is tracked in [TASKLIST.md](../../../TASKLIST.md).

## Context and Problem Statement

Members contribute USDC, but Solana charges fees in SOL. A new member may
have enough USDC to join and no SOL to create the required accounts. Pools
want to help people join while members retain control of their wallets and
pay for their own subsequent transactions.

## Decision Drivers

Keep existing wallets usable, limit pool expenses to approved onboarding
costs and let members acquire SOL without giving anyone continuing access
to personal funds.

## Considered Options

Routine pool reimbursement requires sponsor pricing and allowance accounting
for everyday actions. Requiring every member to obtain SOL independently
adds friction at enrollment. We choose optional pool sponsorship at enrollment
and wallet-funded transactions thereafter.

## Decision Outcome

### Bring your own wallet

Members can connect a compatible external Solana wallet without importing a
seed phrase or creating a ComFi wallet. ComFi prepares the transaction and
the member reviews and signs it in their chosen wallet. Copilot can suggest
actions and prepare drafts. Neither Copilot, a sponsor nor a swap provider
may sign for the member or use a standing spending permission. Remove
delegated execution modes and ignore previously saved delegation settings.

This narrows the fee-payer choices for routine member actions in
[ADR 0005](0005-user-accounts-wallet-authority-and-social-verification.md).
Executing an already authorized [withdrawal ticket](0006-passkey-user-account-administration-and-withdrawal-tickets.md),
running a permissionless crank and operating a [pool automation](0007-pool-service-automations.md)
under its own authority remain separate from signing as a member.

### Sponsored enrollment

A pool can cover an eligible join's network fee and required account creation
costs, including a USDC token account when needed. A funded payer supplies
SOL up front. The joining wallet still signs the join and authorizes any
personal deposit. Sponsorship grants no membership, voting or spending rights
to the payer and does not fund a personal SOL reserve.

Enforce eligibility, available slots and approved sponsorship limits on-chain.
Consume a slot once, atomically with successful enrollment. Keep enrollment
and capacity management separate from routine action pricing. If sponsorship
is unavailable, show the cost and offer a self-funded join or cancellation.

### Personal network reserve

For ordinary member transactions, the member pays fees in SOL. Retire
routine sponsor quotes, quote receipts and pool-funded action allowances.
No deployment key or ComFi quote signer participates in a personal swap.

1. Estimate the SOL needed for fees and account creation. Check the paying
   wallet's native SOL balance. Skip conversion when sufficiently funded.
2. With the user's opt-in, prepare a USDC-to-native-SOL swap when the reserve
   is low. For contributions, cap the suggested spend at a small percentage
   of the contribution and the amount needed to refill the reserve, whichever
   is lower. For other actions offer a separately priced top-up. The percentage
   and reserve target are wallet preferences.
3. Show the personal USDC source, contribution, additional swap spend, total
   debit, fees and minimum SOL output to the same wallet. Preserve the full
   contribution. If the cap or available funds are insufficient, ask the
   member to revise the top-up or fund the wallet directly.
4. Obtain wallet approval for every transaction. When a swap confirms
   separately, refresh balances before preparing or retrying the pool action.
   Unused SOL stays in the wallet even if the member cancels the next step.

[Solana deducts fees before execution](https://solana.com/developers/docs/core/fees/fee-structure).
If the wallet cannot pay for the swap itself, offer an eligible gasless swap
with a separate fee payer or a direct SOL deposit. Never assume a route
exists for a small amount. Members can always fund SOL independently.

## Threat Model and Attack Mitigations

Check the quoted mints, input limit, output destination, minimum received
and expiry against the proposed swap before signing. Reject unexpected
transfers and delegate approvals. A changed quote requires fresh consent.
Check confirmation status before retrying an uncertain submission.

## Invariants and Properties

- Paying fees never authorizes a member action or a transfer of member funds.
- A reserve top-up spends only the selected wallet's personal USDC.
- An ordinary member transaction cannot charge the pool for network costs.

## Consequences

Members can use ComFi without a permanent sponsor service. They manage a
small SOL balance and may see an extra wallet prompt. A swap can succeed
even when the subsequent pool action fails.

## Deployment and implementation

The [existing devnet deployments](../../../fixtures/devnet/README.md) are
obsolete. Start with fresh accounts and the matching IDL. There is no account
migration or compatibility path. GlobalConfig no longer stores a quote
authority. Pool and Member no longer store action pricing or allowances.

[Enrollment](../src/enrollment.rs) uses a dedicated SOL budget and the
signatures of both the joining member and payer. The [sponsor API](../../../services/sponsor-api/README.md)
provides off-chain enrollment and capacity estimates. Ordinary actions such
as `set_alias` require no quote or treasury transfer.
