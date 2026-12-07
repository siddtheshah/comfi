# ADR 0007: Pool Automations

## Status

Proposed — 2026-12-07

## Context and Problem Statement

A pool should be able to install software from a service provider, vote on calls to that software, and authorize it to pull a limited amount of SOL. A court operator can use an automation to manage bookings and member access. A charity can use an automation to accept receipts and pay people outside the pool while its donor members retain governance.

ComFi currently uses a native-USDC vault and member-governed withdrawals. This proposal adds a pool-controlled SOL balance for automations. [ComFi program](../README.md).

## Decision Drivers

- Providers define their own application logic, receipt formats, and public instructions.
- The pool decides what to install, which configuration to approve, how much SOL the automation may pull, and when to revoke that access.
- A provider can deploy instances for many pools. Each instance has its own parent, policy, and spending counters.

## Considered Options

| Option | Consequence |
| --- | --- |
| ComFi defines every payable operation and receipt schema | ComFi can validate individual business rules, and new service types require changes to the core program. |
| Providers implement a common lifecycle and pull under a ComFi allowance | Providers can ship new business rules independently. Members must evaluate the code and the trust implied by the allowance. |

## Decision Outcome

### Accounts and authority

| Entity | Responsibility |
| --- | --- |
| `AutomationDeployer` | A provider-controlled factory or registry. It creates an automation for a specified pool and publishes the implementation program, interface version, and instance address. Creating an instance gives it no treasury access. Pools can integrate deployers independently. |
| `Automation` | A provider program's instance with an immutable `parent_pool`, a deployer reference, and provider-defined state. It implements the core methods and can expose additional instructions such as `post_receipt`, `book`, `claim`, or `on_event`. |
| `AutomationInstallation` | A ComFi-owned link from one pool to one instance. It records the implementation program, instance and PDA authority, installation generation, approved payout destination, and spending policy. It serves as the source of truth for whether the instance may pull from the pool. |

Either the provider or a member can prepare the link. Only a passed pool proposal can activate it or grant an allowance. On installation ComFi verifies the program and instance, checks the instance's parent and authority derivation, and binds those values to the record. The factory can create another instance for a different pool, with independent authorization. An installed automation can submit a proposal scoped to its own link. It can propose a renewal, a new policy, or an ordered batch of its own calls. Only eligible pool members vote. [ComFi proposal lifecycle](../src/pool.rs).

### Core interface

These are logical inputs and outputs. The wire specification will define Anchor instruction discriminators, account layouts, errors, and serialization.

| Method | Authority and result |
| --- | --- |
| `install(pool, initial_config)` | Invoked on governance-approved activation. Initializes the integration and makes its link active. The hook and activation commit together. |
| `configure(config_bytes)` | Invoked for a governance-approved update to pool-facing configuration. The automation defines the encoding and interpretation. ComFi binds the approved bytes to the proposal and advances the recorded configuration revision on success. Changes to the SOL policy are handled directly by ComFi. The automation can separately maintain application state through its own instructions. |
| `pull(max_lamports, min_lamports, request_id)` | Draws up to `max_lamports` and returns the amount drawn. Omitting the maximum requests all available under the policy. The minimum lets a caller require the full price or reward. The automation authenticates the call into ComFi with its instance PDA. Public callers only reach the methods the provider exposes. |
| `uninstall()` | A governance-approved ComFi action revokes the link. The provider may implement an uninstall hook for its own cleanup. Governance can revoke access even if the hook fails or the provider is unavailable. |
| `parent_pool` | Immutable address of the ComFi pool. Automations and clients can use it to read the pool and its membership records from ComFi. |

Governance can approve an ordered batch of calls encoded as program instructions. Bind the instance, installation generation, instruction data, account identities and roles, expiry, and call order to the proposal. Keep batches small enough to execute atomically in one transaction. For governance-dispatched calls, ComFi uses an installation-scoped authority and forwards only the approved accounts and necessary privileges. The provider can define any additional methods and their access rules. [Solana transactions](https://solana.com/developers/docs/core/transactions) and [cross-program invocation](https://solana.com/developers/docs/core/cpi).

Solana disallows `ComFi → Automation → ComFi` within one call stack. The funding path starts at an automation instruction, which calls ComFi's `pull_automation_sol` using its PDA. A governance-dispatched call can record an intent for a later funded run. The approval can grant a standing policy or a short-lived allowance for that run. Install, configure, and cleanup hooks use the governance dispatch path. [Solana cross-program invocation](https://solana.com/developers/docs/core/cpi).

### SOL policy and pull settlement

Use a dedicated ComFi-owned SOL vault per pool. Members explicitly fund it with SOL designated for automation spending. Track credited SOL separately from the rent reserve and any unsolicited balance. Governance specifies where unused SOL goes on pool closure before accepting automation deposits. The existing USDC vault and member refund accounting are independent of this balance. [Solana account ownership and rent](https://solana.com/developers/docs/core/accounts/account-structure).

Every policy sets a start, expiry, and lifetime cap. It may also limit each draw and each clock-based spending window. Each policy fixes the receiving account, typically the instance's SOL vault. Given a valid request, ComFi computes the smallest of the requested maximum, spendable pool SOL, remaining lifetime and window amounts, and any per-draw cap. A positive amount meeting the requested minimum settles. A zero result or a result below the minimum fails without consuming the request. With a limit per draw, the instance can still make multiple draws up to its window and lifetime caps. Allowances grant spending authority against a shared balance, so other authorized draws can affect what's available.

ComFi validates the PDA signature, parent pool, installation generation, current policy revision, destination, and pool status on every pull. It debits the vault, updates budget counters, and records the installation, policy revision, request ID, and amount atomically. Duplicate request IDs for an installation cannot draw again. Application-level uniqueness, such as detecting a receipt submitted twice under different IDs, belongs to the automation. Policy edits preserve spend history for the same grant. Any additional lifetime authority must be made explicit in the vote. Disable or revoke access before closing the SOL vault. A locked, rolling over, or closing pool cannot fund a pull.

Once SOL transfers to the approved account, the automation controls it under its own program rules. Revocation stops future draws. Recovery of previously drawn funds, downstream payments, and fulfillment depends on the provider's code and terms. A provider can pull and pay a merchant or claimant atomically in the same transaction by propagating any payout failure.

### Weekly tennis court rental

1. The venue deploys an automation for the pool. Members vote to install it and approve a SOL allowance with a weekly spending window and a lifetime cap. The venue can submit a proposal for renewal.
2. The merchant posts a signed receipt or booking commitment. The automation defines the format, verifies the merchant and reservation, and uses the receipt to allowlist the pool for the named slot. A keeper can submit a scheduled purchase. The automation draws exactly the required amount under its policy and records that the slot is paid. A hosted venue system can reconcile the booking against the resulting on-chain state.
3. At check-in, the venue checks that the pool is allowlisted and the session is paid. After verifying the visitor controls the wallet, it uses `parent_pool` to look up the wallet's ComFi membership record and apply the venue's eligibility rule.

### Charity receipt rewards

1. Donor members vote to install a rewards automation, approve its rules and any verifier configuration, and cap its SOL allowance. Individual claims can settle under the standing policy. Donor members retain their ability to reconfigure or uninstall the automation through governance.
2. A Samaritan posts a receipt or signed proof to the automation. The automation defines evidence requirements, verifies eligibility, binds the claim to the recipient, and prevents duplicate processing. For example, off-chain reviewers can attest to a receipt so the claimant need not publish personal data on-chain.
3. The claimant or a relayer submits `claim`. The automation draws the required amount and pays the eligible claimant, with receipt consumption and payout committed in the same transaction. Claiming requires no membership and confers no vote.

### Events and third-party apps

Indexers can relay finalized money-movement events to subscribers. A social app, review service, or other protocol can expose events or proofs an automation understands. Each automation decides how to handle them. If handling an event draws SOL, the same grant and live budget checks apply. Schedules, calling privileges, receipt formats, and semantic deduplication live in provider code.

## Trust and Invariants

- A provider may deploy arbitrary application logic. The install proposal should show the exact program and instance, who can upgrade the program or change its settings, the configured payout destination, and the maximum SOL exposure. A provider upgrade or a permissive custom instruction can change what an automation does within its existing allowance.
- ComFi protects the vault and enforces the limits of each grant. An automation can exhaust that grant even if its payouts or fulfillment differ from what members expected. Evidence validation and downstream effects are part of the integration that voters approve.
- Only governance can activate, expand, or revoke a draw authority. Every debit is attributable to one current installation and policy. Service submitters, keepers, and claimants receive no voting power through these roles.
- Uninstalling and reinstalling produces a new generation. Old calls and approvals cannot bind to it. A new grant requires a new vote with its full exposure displayed.

## Consequences

The same installation and funding contract works across providers, while their methods and receipts can evolve independently. Pools take on the responsibility of reviewing programs, administrative keys, and fulfillment terms. Small grants with explicit expiry and observable activity make the amount at risk legible at the time of the vote.

## Implementation References

1. Add installation and policy accounts and extend governance for lifecycle actions and ordered calls. Keep existing proposal discriminants and account decoding compatible. [Current proposal and rollover code](../src/pool.rs).
2. Implement and verify SOL funding, pull settlement, revocation, and closure. Exercise multiple pools and instances, concurrent draws, failed payouts, policy changes, and uninstall with a failing hook. [Program entry points](../src/lib.rs).
3. Build reference booking and receipt reward automations, plus a governance preview that shows the effective allowance and provider control. Reuse the keeper pattern for scheduled transactions. [Keeper](../../../scripts/crank-keeper.mjs).
