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
| `AutomationDeployerFactory` | The ComFi application registry of supported, versioned automation types. Each provider registers its own `AutomationDeployer` under a unique type ID. The factory routes draft validation and preparation to that deployer. Installing provider code into the app remains an explicit integration step. |
| `AutomationDeployer` | A provider-controlled factory or registry. It creates an automation for a specified pool and publishes the implementation program, interface version, and instance address. Creating an instance gives it no treasury access. Pools can integrate deployers independently. |
| `Automation` | A provider program's instance with an immutable `parent_pool`, a deployer reference, and provider-defined state. It implements the core methods and can expose additional instructions such as `post_receipt`, `book`, `claim`, or `on_event`. |
| `AutomationInstallation` | A ComFi-owned link from one pool to one instance. It records the approved program deployment, instance and PDA authority, installation generation, configuration revision, governance settings, and SOL spending policy. It serves as the source of truth for whether the instance may pull from the pool. |

Either the provider or a member can prepare the link. Only a passed pool proposal can activate it or grant an allowance. On installation ComFi verifies the program and instance, checks the instance's parent and authority derivation, and binds those values to the record. The factory can create another instance for a different pool, with independent authorization. An installed automation can submit a proposal scoped to its own link. It can propose a renewal, a new policy, or an ordered batch of its own calls. Only eligible pool members vote. [ComFi proposal lifecycle](../src/pool.rs).

### Catalog registration and proposal specs

Providers deploy `AutomationDeployer` accounts under their own deployer programs (`deployer_program`), publishing an `AutomationDeployerHeader` prefix (`interface_version`, `authority`, `implementation_program`, `type_id`, `title`, `description`) followed by provider-defined deployer state (such as venue slot reservations or accredited receipt reviewers). Each child `Automation` instance starts with an `AutomationHeader` prefix binding `parent_pool`, `parent_deployer`, `deployer_program`, and its canonical `[b"automation_authority", instance]` bump.

A deployer authority can register its `AutomationDeployer` factory in ComFi's on-chain catalog (`RegisteredAutomationDeployer`, seeded by `[b"automation_deployer", deployer]`). ComFi verifies on-chain that the `deployer` account and `implementation_program` exist and match the header before recording the listing. Deployers carry no pool-specific configuration; pools configure each `Automation` instance independently at installation or reconfiguration time. Pools can discover listed deployers across all provider programs via ComFi's catalog or integrate an unlisted `AutomationDeployer` directly.

Application adapters registered in `AutomationDeployerFactory` validate and encode per-pool configuration bytes and suggest initial SOL spending policies without holding signing or deployment authority. Proposal payloads (`AutomationProposalSpec`, seeded by `[b"automation_spec", pool, spec_hash]`) bind the exact deployment slot, expected installation generation and configuration revision, per-pool `config_bytes`, SOL spending policy, governance overrides, and any ordered CPI call batch by SHA-256 digest inside `ProposalAction` (`InstallAutomation`, `ConfigureAutomation`, `InvokeAutomation`, `UninstallAutomation`, and `ConfigureAutomationVault`). During `automation_install`, `automation_configure`, and `automation_uninstall` CPIs, ComFi forwards `parent_deployer` and `deployer_program` alongside ComFi's installation-scoped `dispatch_authority` signer PDA (`[b"automation_dispatch", installation]`) so the `Automation` instance can read, mutate, or CPI into its parent deployer.

### Governance settings and approvals

The ComFi-owned installation configuration sets the voting threshold, timelock, and proposal expiry for automation actions. The initial installation uses the pool's existing spender-limit proposal rules. Any change to the installation's governance settings must pass under the current rules before the new rules take effect. ComFi enforces these settings. A provider-submitted proposal uses a designated payer for account rent and is subject to a limit on pending proposals configured for that installation.

Proposals bind the approved deployment and the configuration revision they were evaluated against. ComFi checks both at execution and requires a fresh vote for stale proposals. A provider upgrade suspends new draws and governance-dispatched calls under the previous deployment approval. The pool must approve the new deployment before its spending authority can resume. Revocation remains available through a ComFi-only governance action, independent of the provider deployment. [Solana program upgrades](https://solana.com/developers/docs/core/programs/program-deployment#upgrading-programs).

### Core interface

These are logical inputs and outputs. The wire specification will define Anchor instruction discriminators, account layouts, errors, and serialization.

| Method | Authority and result |
| --- | --- |
| `install(pool, initial_config)` | Invoked on governance-approved activation. Initializes the integration and makes its link active. The hook and activation commit together. |
| `configure(config_bytes)` | Invoked for a governance-approved update to pool-facing configuration. The automation defines the encoding and interpretation. ComFi binds the approved bytes to the proposal and advances the recorded configuration revision on success. Changes to the SOL policy are handled directly by ComFi. The automation can separately maintain application state through its own instructions. |
| `pull(max_lamports, min_lamports, request_id)` | Draws up to `max_lamports` and returns the amount drawn. Omitting the maximum requests all available under the policy. The minimum lets a caller require the full price or reward. The automation authenticates the call into ComFi with its instance PDA. Public callers only reach the methods the provider exposes. |
| `uninstall()` | A governance-approved ComFi action revokes the link. The provider may implement an uninstall hook for its own cleanup. Governance can revoke access even if the hook fails or the provider is unavailable. |
| `parent_pool` | Immutable address of the ComFi pool. Automations and clients can use it to read the pool and its membership records from ComFi. |

Governance can approve an ordered batch of calls encoded as program instructions. The proposal also binds the instance, installation generation, instruction data, account identities and roles, expiry, and call order. Keep batches small enough to execute atomically in one transaction. For governance-dispatched calls, ComFi uses an installation-scoped authority and forwards only the approved accounts and necessary privileges. The provider can define additional methods and their access rules. [Solana transactions](https://solana.com/developers/docs/core/transactions) and [cross-program invocation](https://solana.com/developers/docs/core/cpi).

Solana disallows `ComFi → Automation → ComFi` within one call stack. The funding path starts at an automation instruction, which calls ComFi's `pull_automation_sol` using its PDA. An approval can set a standing spend limit or a short-lived limit for a later funded run. Install, configure, and cleanup hooks use the governance dispatch path. [Solana cross-program invocation](https://solana.com/developers/docs/core/cpi).

### USDC treasury withdrawals

An active installation can receive the same cycle-specific `SetSpenderLimit` authorization as a member. Its spender identity is the ComFi PDA derived from `["automation_spender", installation, generation_le_u64, approved_deployment_slot_le_u64]`. The address identifies the spender in the proposal, `SpenderCycle.member` and `WithdrawalRequest.requester`. It has no member account or vote. Reinstallation or approval of another deployment invalidates previous grants and requests. ComFi verifies the live provider deployment when granting, requesting and settling.

The instance authority signs a request by CPI. A funded member executes the exact amount through the common withdrawal logic. A capped transfer requires a USDC account owned by the instance authority. An approved withdrawal can pay the specified merchant account directly. A cap expires at rollover and pending requests are evaluated against the execution cycle. All funded members share the accounting benefit because there is no requesting member to exclude. The separate SOL policy has no effect on USDC.

### SOL policy and pull settlement

Use a dedicated ComFi-owned SOL vault per pool. Members explicitly fund it with SOL designated for automation spending. Track credited SOL separately from the rent reserve and any unsolicited balance. Before accepting automation deposits, governance records the closure recipients for unused credited SOL, the rent reserve, and any unsolicited lamports. The existing USDC vault and member refund accounting are independent of this balance. [Solana account ownership and rent](https://solana.com/developers/docs/core/accounts/account-structure).

Treat each installation as a spender with its own governance-approved SOL limit. The existing member spender limit is the model for capped authority. The installation holds that authority and confers no membership or voting rights. Each policy sets a start, expiry, and lifetime cap. It may also limit each draw and each clock-based spending window. The policy fixes the receiving account, typically the instance's SOL vault. If members want ComFi to enforce the final recipient, they can set that recipient as the receiving account for the applicable spend limit. Given a valid request, ComFi computes the smallest of the requested maximum, spendable pool SOL, remaining lifetime and window amounts, and any per-draw cap. A positive amount meeting the requested minimum settles. A zero result or a result below the minimum fails without consuming the request. With a limit per draw, the instance can still make multiple draws up to its window and lifetime caps. Allowances grant spending authority against a shared balance, so other authorized draws can affect what's available. [Member spender limits](../src/pool.rs).

ComFi validates the PDA signature, parent pool, installation generation, approved program deployment, current policy revision, destination, and pool status on every pull. It debits the vault, updates budget counters, and writes a queryable settlement record atomically. The record identifies the installation generation, policy revision, request ID, and amount. A request ID can settle only once within an installation generation. Policy edits preserve the replay records for that generation and the spend history for the same grant. Any additional lifetime authority must be made explicit in the vote. Application-level uniqueness, such as detecting a receipt submitted twice under different IDs, belongs to the automation.

Once SOL transfers to the approved account, that account's authority controls it. When the provider controls the account, recovery of previously drawn funds, downstream payments, and fulfillment depend on its code and terms. A provider can pull and pay a merchant or claimant atomically in the same transaction by propagating any payout failure.

### Pool closure

A locked or rolling-over pool blocks draws. Entering closure disables every automation grant immediately, whether the pool closes by vote or automatically. Anyone can then finalize the SOL vault to the recorded closure recipients. Settlement requires no provider hook, further vote, or iteration over installations. [Pool locking and automatic closure](0002-low-quorum-pool-locking.md).

### Scheduled execution and retries

Pool configuration defines retry defaults and limits for scheduled runs, including the retry window, transaction-fee budget, and operator notification policy. The automation configures the schedule and the business cutoff within those limits. For example, retrying a booking stops when its reservation expires. The keeper uses a designated fee payer and stops submitting when the fee budget is exhausted. It may retry temporary failures such as a required pool rollover or insufficient available SOL while the applicable deadlines and fee budget permit.

A keeper reuses the same request ID for every attempt at the same operation. After an uncertain submission, it checks the on-chain settlement record before resubmitting. Deduplication applies across policy edits and remains mandatory for every pool. ComFi retains the replay records while the installation generation can draw, including during a temporary suspension. [Cycle keeper](../../../scripts/crank-keeper.mjs).

### Weekly tennis court rental

1. The venue deploys an automation for the pool. Members vote to install it and approve a SOL allowance with a weekly spending window and a lifetime cap. The venue can submit a proposal for renewal.
2. The merchant posts a signed receipt or booking commitment. The automation defines the format, verifies the merchant and reservation, and uses the receipt to allowlist the pool for the named slot. A keeper can submit a scheduled purchase. The automation draws exactly the required amount under its policy and records that the slot is paid. A hosted venue system can reconcile the booking against the resulting on-chain state.
3. At check-in, the venue checks that the pool is allowlisted and the session is paid. After verifying the visitor controls the wallet, it uses `parent_pool` to look up the wallet's ComFi membership record and apply the venue's eligibility rule.

### Charity receipt rewards

1. Donor members vote to install a rewards automation, approve its rules and any verifier configuration, and cap its SOL allowance. Individual claims can settle under the standing policy. Donor members retain their ability to reconfigure or uninstall the automation through governance.
2. A Samaritan posts a receipt or signed proof to the automation. The automation defines evidence requirements, verifies eligibility, binds the claim to the recipient, and prevents duplicate processing. For example, off-chain reviewers can attest to a receipt so the claimant need not publish personal data on-chain.
3. The claimant or a relayer submits `claim`. The automation draws the required amount and pays the eligible claimant, with receipt consumption and payout committed in the same transaction. Claiming requires no membership and confers no vote.

### Events and third-party apps

Indexers can relay finalized money-movement events to subscribers. A social app, review service, or other protocol can expose events or proofs an automation understands. Each automation decides how to handle them. If handling an event draws SOL, the same grant and live budget checks apply. The provider defines calling privileges, receipt formats, and application-level deduplication.

## Trust and Invariants

- A provider may deploy arbitrary application logic. The install proposal should show the program deployment and instance, who can upgrade the program or change its settings, the configured payout destination, and the maximum SOL exposure. Voters should evaluate what the approved code and provider settings allow, including through public instructions.
- ComFi protects the vault and enforces the limits of each grant. An automation can exhaust that grant even if its payouts or fulfillment differ from what members expected. Evidence validation and downstream effects are part of the integration that voters approve.
- Governance activates, expands, and revokes individual grants. Pool closure disables all grants. Every debit is attributable to one current installation and policy. Service submitters, keepers, and claimants receive no voting power through these roles.
- Uninstalling and reinstalling produces a new generation. Old calls and approvals cannot bind to it. A new grant requires a new vote with its full exposure displayed.

## Consequences

The same installation and funding contract works across providers, while their methods and receipts can evolve independently. Pools take on the responsibility of reviewing programs, administrative keys, and fulfillment terms. Small grants with explicit expiry and observable activity make the amount at risk legible at the time of the vote.

## Implementation References

1. Add installation and policy accounts and extend governance for lifecycle actions and ordered calls. Verify deployment and configuration revision checks, and keep existing proposal discriminants and account decoding compatible. Manual automation finalization after the deadline uses the electorate recorded at that cycle's rollover. [Proposal electorate at rollover](../README.md#proposal-electorate-at-rollover).
2. Implement and verify SOL funding, pull settlement, revocation, and closure. Exercise multiple pools and instances, concurrent draws, failed payouts, replay across policy edits, a provider upgrade, and uninstall with a failing hook. Verify both voted closure and automatic closure without an eligible electorate. [Program entry points](../src/lib.rs).
3. Build reference booking and receipt reward automations, plus a governance preview that shows the effective allowance and provider control. Extend the keeper pattern to apply pool retry limits and reconcile ambiguous submissions. [Keeper](../../../scripts/crank-keeper.mjs).
