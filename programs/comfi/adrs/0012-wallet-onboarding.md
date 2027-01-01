# ADR 0012: Wallet onboarding and retirement of sponsored enrollment

## Status

Accepted on 2027-01-01. Implemented and [verified on isolated localnet](0012-verification.md)
on `next-release`. Profile creation and linking remain testing-only.
Upgrades to retained deployments are blocked. This decision supersedes the
USDC enrollment incentive in [ADR 0008](0008-wallet-funding-and-onboarding.md)
and [ADR 0009](0009-execution-and-fee-payers.md). It preserves the member fee
model and [ADR 0011 settlement rules](0011-rollover-liveness.md).

## Context and Problem Statement

Sponsored enrollment pays a creator-funded USDC bonus after the joining
wallet has paid SOL for setup and supplied its initial deposit. A member
short of either asset still cannot join. The bonus adds a separate vault,
a second admission path and a permanent cross-pool reward record per wallet.
A winning closure vote can also strand the creator's unused budget.
See [open findings](../../../ISSUES.md).

## Decision Drivers

Keep wallet choice independent of pool membership. Preserve user control
of funds, avoid duplicate admission logic and give existing balances a
safe exit before retiring any instruction.

## Considered Options

Keeping the bonus would preserve a recruitment incentive while retaining
the separate custody and refund obligations. Funding SOL from the pool would
reintroduce the fee sponsorship retired in ADR 0008. We choose member-funded
onboarding for both wallet types. Creators may give personal assistance
outside the protocol.

## Decision Outcome

| Member choice | Profile behavior | Pool behavior |
| --- | --- | --- |
| Bring a Solana wallet | Connect without importing private keys. Link to a profile only on explicit consent and proof of control. | Sign with the selected external wallet. |
| Create a ComFi app wallet | Create a user-controlled Solana wallet and automatically attach it to the intended ComFi profile in the same onboarding flow. | Sign with the selected app wallet. |

### Profile association

Show the profile, network, wallet address and fee payer before confirmation.
Follow the [ADR 0006 authorization model](0006-passkey-user-account-administration-and-withdrawal-tickets.md#8-operation-contract-and-rollout).
For a new profile, bind the initial wallet during account creation with its
signature and first passkey. For an existing profile, collect the existing
linked wallet signature, registered passkey approval and new wallet signature.
Automatic attachment removes a separate manual linking step. It preserves
all authorization checks. Connecting, switching or restoring a wallet alone
cannot change a profile.

Provide a recovery or backup step before funding. Verify the confirmed
profile and address before reporting success. If confirmation is uncertain,
look up the association first. Keep the same wallet recoverable and resume
the pending link if necessary. Never silently replace a wallet, attach it to
another profile or ask for a deposit while app-wallet setup is incomplete.

### Membership and payment

Both wallets use the same pool rules. Preserve open admission and existing
governance-approved invitations, capacity, minimum deposit, quorum and rollover
checks. Profile linking grants no membership, votes, spending authority or
rights to another wallet's claims. It cannot move a membership or change
a payment destination. Pool operations require no profile service lookup.

Estimate SOL fees and account creation costs separately from required USDC.
Show shortfalls and allow cancellation, funding and recheck. The joining
wallet supplies both assets. Require explicit authorization for each financial
action. No automatic swap, deposit reduction, joining reward or pool reimbursement.
Rollover rebates and automation rewards remain governed separately.

### Retirement and existing funds

1. Inventory retained deployments, program versions, budgets, vault balances
   and outstanding creator claims. Use the [deployment inventory](../../../fixtures/adr12/README.md)
   as a starting point. Record unknowns separately from verified zero balances.
2. Stop new budget funding and sponsored joins together. Fresh deployments
   omit the reward path. On retained deployments preserve creator cancellation
   until all budgets have been reconciled. Never upgrade away the only exit.
3. Block cancellation during rollover and while a winning vote awaits handoff.
   Once closure owns the lock, allow the creator to recover the separate
   budget after immediate seal, normal publication or recovery. Verify the
   creator, pool, budget, vault authority, mint and creator-owned destination.
   Transfer the remaining USDC and close the budget and vault atomically.
   Failed transfers must remain retryable. No member tally or notice is needed
   for these creator funds.
4. Retire unused account creation, quotes and tooling. Preserve historical
   decoding and evidence of prior rewards. Remove the legacy exit only after
   verifying no retained budget needs it. No live deployment is authorized here.

## Threat Model and Attack Mitigations

Bind wallet proofs to the intended account and operation. Reject stale,
replayed or mismatched approvals. Keep private keys and recovery material
out of profile records, logs and analytics. Removing the bonus removes the
incentive to collect it through multiple wallets. Admission controls remain
necessary. Closure ballots remain independent of onboarding and budget cleanup.

## Invariants and Properties

- One confirmed link per intended profile and wallet on retry. Linking
  creates no pool privileges and moves no funds beyond authorized network
  fees and account rent.
- A retired enrollment budget pays only its creator. For each vault, the
  opening balance plus subsequent credits equals rewards paid, creator
  refunds and remaining balance combined. Account for rent separately in SOL.
- Enrollment recovery changes neither pool capital nor accepted liabilities,
  earned rebates, escrow, voting weight or closure refunds.

## Consequences

The pool has fewer custody and admission paths. Members lose the joining
incentive and still need SOL before joining. The app must support safe
wallet recovery and resumable profile linking.

## Implementation References

The former private quote service signed only join and capacity estimates.
Its capacity request required sponsored slots. A search of workspace dependencies,
imports, route callers and scripts found no independent consumer. Ordinary
[admission checks](../../../apps/web/src/membership.ts) use the pool’s member
count and cap directly. [Deposit history](../../../apps/web/src/deposit-history.ts)
still reads prior sponsored joins and counts only the member’s initial deposit.

[Localnet onboarding](../../../apps/web/src/UserAccountPanel.tsx) uses
[resumable wallet setup](../../../apps/web/src/app-setup.ts) and the
[profile client](../../../apps/web/src/user-account.ts). The
[testing program](../../user-account/README.md) uses a software authenticator.
Pool actions remain independent. The reward path retains only
[creator recovery](../src/enrollment.rs). See the
[inventory and deployment gate](../../../fixtures/adr12/README.md) and
[work plan](../../../TASKLIST.md#adr-0012-implementation-scope).
