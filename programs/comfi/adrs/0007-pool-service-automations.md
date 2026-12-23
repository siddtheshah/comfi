# ADR 0007: Pool Automations

## Status

Proposed — 2026-12-07. Revised 2026-12-21 under [ADR 0009](0009-execution-and-fee-payers.md), which governs execution and fee payment.

## Context and Problem Statement

A pool should be able to install software from a service provider, vote on calls to that software, and authorize limited USDC spending. A court operator can use an automation to manage bookings and member access. A charity can use an automation to accept receipts and pay people outside the pool while its donor members retain governance.

The pool handles installation, governance, spending authorization and USDC settlement. The provider handles scheduling, keeper access policy, fulfillment and execution incentives.

## Decision Drivers

- Providers define their own application logic, receipt formats, public instructions, and internal keeper access policy (dedicated registered keeper or open crankers).
- ComFi stays keeper-agnostic: the pool decides what to install, which configuration to approve, how much USDC the automation may request within a cycle, and when to revoke that access, without storing or enforcing who cranks an automation.
- A provider can deploy instances for many pools. Each instance has its own parent, policy, and spending counters.

## Considered Options

| Option | Consequence |
| --- | --- |
| ComFi defines every payable operation and receipt schema | ComFi can validate individual business rules, and new service types require changes to the core program. |
| Providers use a common lifecycle and the existing USDC withdrawal process | Providers can ship new business rules independently. Members must evaluate the code and the trust implied by the allowance. |

## Decision Outcome

### Accounts and authority

| Entity | Responsibility |
| --- | --- |
| `AutomationDeployerFactory` | The ComFi application registry of supported, versioned automation types. Each provider registers its own `AutomationDeployer` under a unique type ID. The factory routes draft validation and preparation to that deployer. Installing provider code into the app remains an explicit integration step. |
| `AutomationDeployer` | A provider-controlled factory or registry. It creates an automation for a specified pool and publishes the implementation program, interface version, and instance address. Creating an instance gives it no treasury access. Pools can integrate deployers independently. |
| `Automation` | A provider program's instance with an immutable `parent_pool`, a deployer reference, and provider-defined state (including any optional internal keeper policy). It implements the core methods and can expose additional instructions such as `post_receipt`, `book`, `claim`, or `on_event`. |
| `AutomationInstallation` | A ComFi-owned link from one pool to one instance. It records the approved program deployment, instance and PDA authority, installation generation, configuration revision, and governance settings. It is keeper-agnostic (storing no keeper address or execution-caller policy) and identifies the installation eligible for a separate USDC grant. |

Either the provider or a member can prepare the link. Only a passed pool proposal can activate it or grant an allowance. On installation ComFi verifies the program and instance, checks the instance's parent and authority derivation, and binds those values to the record. The factory can create another instance for a different pool, with independent authorization. An installed automation can submit a proposal scoped to its own link. It can propose a renewal, a configuration change, or an ordered batch of its own calls. Only eligible pool members vote. [ComFi proposal lifecycle](../src/pool.rs).

### Catalog registration and proposal specs

Providers deploy `AutomationDeployer` accounts under their own deployer programs (`deployer_program`), publishing an `AutomationDeployerHeader` prefix (`interface_version`, `authority`, `implementation_program`, `type_id`, `title`, `description`) followed by provider-defined deployer state (such as venue slot reservations or accredited receipt reviewers). Each child `Automation` instance starts with an `AutomationHeader` prefix binding `parent_pool`, `parent_deployer`, `deployer_program`, and its canonical `[b"automation_authority", instance]` bump.

A deployer authority can register its `AutomationDeployer` factory in ComFi's on-chain catalog (`RegisteredAutomationDeployer`, seeded by `[b"automation_deployer", deployer]`). ComFi verifies on-chain that the `deployer` account and `implementation_program` exist and match the header before recording the listing. Deployers carry no pool-specific configuration. Pools configure each `Automation` instance independently at installation or reconfiguration time. Pools can discover listed deployers across all provider programs via ComFi's catalog or integrate an unlisted `AutomationDeployer` directly.

Application adapters registered in `AutomationDeployerFactory` validate and encode per-pool configuration bytes and preview requested USDC limits without holding signing or deployment authority. Proposal payloads (`AutomationProposalSpec`, seeded by `[b"automation_spec", pool, spec_hash]`) bind the exact deployment slot, expected installation generation and configuration revision, per-pool `config_bytes`, governance overrides, and any ordered CPI call batch by SHA-256 digest inside `ProposalAction` (`InstallAutomation`, `ConfigureAutomation`, `InvokeAutomation` and `UninstallAutomation`). During `automation_install`, `automation_configure`, and `automation_uninstall` CPIs, ComFi forwards `parent_deployer` and `deployer_program` alongside ComFi's installation-scoped `dispatch_authority` signer PDA (`[b"automation_dispatch", installation]`) so the `Automation` instance can read, mutate, or CPI into its parent deployer.

### Governance settings and approvals

The ComFi-owned installation configuration sets the voting threshold, timelock, and proposal expiry for automation actions. The initial installation uses the pool's existing spender-limit proposal rules. Any change to the installation's governance settings must pass under the current rules before the new rules take effect. ComFi enforces these settings. A provider-submitted proposal uses a designated payer for account rent and is subject to a limit on pending proposals configured for that installation.

Proposals bind the approved deployment and the configuration revision they were evaluated against. ComFi checks both at execution and requires a fresh vote for stale proposals. A provider upgrade suspends new spending and governance-dispatched calls under the previous deployment approval. The pool must approve the new deployment before its spending authority can resume. Revocation remains available through a ComFi-only governance action, independent of the provider deployment. [Solana program upgrades](https://solana.com/developers/docs/core/programs/program-deployment#upgrading-programs).

### Core interface

These are logical inputs and outputs. The wire specification will define Anchor instruction discriminators, account layouts, errors, and serialization.

| Method | Authority and result |
| --- | --- |
| `install(pool, initial_config)` | Invoked on governance-approved activation. Initializes the integration and makes its link active. The hook and activation commit together. |
| `configure(config_bytes)` | Invoked for a governance-approved update to pool-facing configuration. The automation defines the encoding and interpretation. ComFi binds the approved bytes to the proposal and advances the recorded configuration revision on success. The automation can separately maintain application state through its own instructions. |
| `request_automation_withdrawal` | The provider calls ComFi through its instance authority PDA. Settlement follows the withdrawal rules below. |
| `uninstall()` | A governance-approved ComFi action revokes the link. The provider may implement an uninstall hook for its own cleanup. Governance can revoke access even if the hook fails or the provider is unavailable. |
| `parent_pool` | Immutable address of the ComFi pool. Automations and clients can use it to read the pool and its membership records from ComFi. |

Governance can approve an ordered batch of calls encoded as program instructions. The proposal also binds the instance, installation generation, instruction data, account identities and roles, expiry, and call order. Keep batches small enough to execute atomically in one transaction. For governance-dispatched calls, ComFi uses an installation-scoped authority and forwards only the approved accounts and necessary privileges. The provider can define additional methods and their access rules. [Solana transactions](https://solana.com/developers/docs/core/transactions) and [cross-program invocation](https://solana.com/developers/docs/core/cpi).

Keep governance dispatch and funding requests in separate calls. The provider initiates requests from its own instruction. A governance hook cannot re-enter ComFi to withdraw funds. [Solana cross-program invocation](https://solana.com/developers/docs/core/cpi).

### USDC treasury withdrawals

An active installation can receive the same cycle-specific `SetSpenderLimit` authorization as a member. Its spender identity is the ComFi PDA derived from `["automation_spender", installation, generation_le_u64, approved_deployment_slot_le_u64]`. The address identifies the spender in the proposal, `SpenderCycle.member` and `WithdrawalRequest.requester`. It has no member account or vote. Reinstallation or approval of another deployment invalidates previous grants and requests. ComFi verifies the live provider deployment when granting, requesting and settling.

The instance authority signs a request by CPI. A funded member settles capped spending to a USDC account owned by the instance authority. A cap expires at rollover and pending capped requests are evaluated against the execution cycle. [One-time withdrawals](0010-pool-rebate-eligibility.md#one-time-withdrawals-settle-only-at-rollover) settle only in `roll_cycle` for the exact approved amount and destination, which may be a merchant account. All funded members share the accounting benefit because there is no requesting member to exclude. A grant alone moves no money. Installing an automation grants no spending limit.

### Provider execution and retries

After settlement, the provider controls funds in the instance's USDC account.
A direct merchant payment does not fund that account. The provider must plan
for service costs and any crank rewards before payment is due. Revocation,
expiry or pool closure stops further pool spending. It cannot recover funds
already paid out. The proposal must explain the treatment of outstanding
commitments and unused funds on uninstall or closure.

**ComFi stays keeper-agnostic**: `AutomationInstallation`, ComFi's governance
lifecycle, and ComFi's USDC withdrawal path never store, validate, or enforce
who invokes an automation's execution cranks. Each automation decides its own
keeper access policy internally:

- **Dedicated registered keeper**: the automation stores an optional internal
  `registered_keeper` (set, rotated, or cleared under the automation's own
  authority or governance configuration) and rejects execution cranks from any
  other caller.
- **Open crankers**: the automation leaves its registered keeper unset (or
  imposes no caller restriction), allowing any wallet or third-party keeper to
  submit due work.

In either mode, the submitting caller pays SOL for transaction fees and any
fulfillment-record account rent. The provider program checks its internal
keeper authorization (if a registered keeper is configured), along with the
schedule, cutoff, evidence, beneficiary and available USDC balance. It commits
the effect, marks the operation complete and pays any configured USDC caller
reward from the automation's own funds in one transaction. The caller — whether
a registered keeper or an open cranker — cannot use this path to settle a pool
withdrawal. Provider-specific methods may still require authenticated evidence.

The provider runs or arranges a keeper, manages key rotation when using a
dedicated registered keeper, sets retry limits, monitors funding and alerts on
missed deadlines. When an automation leaves execution open to any cranker (or
clears its registered keeper for open-cranker fallback), third-party callers
can help even when the provider's keeper is offline. Reuse the same business
identifier across attempts and reconcile uncertain transactions against
on-chain state before retrying. See
[execution and fee payers](0009-execution-and-fee-payers.md).

### Weekly tennis court rental

Members approve a venue installation and a cycle spending limit. The venue
requests USDC under its cap and a funded member settles it before the reservation. When
a slot is due, the automation's registered keeper — or any cranker if the
automation leaves execution open — presents the venue's signed commitment. The
program checks its internal keeper policy (if configured) and the parent
deployer's shared slot reservations, pays the merchant and records access for
that pool. A competing crank cannot reserve or earn a reward for the same slot
twice. The venue reconciles confirmed bookings at check-in.

### Charity receipt rewards

A funded instance verifies an accredited reviewer's evidence and binds the
receipt to the approved recipient. The automation's registered keeper — or any
claimant or relayer when execution is open — submits it. The program enforces
its internal keeper policy (if configured), consumes the receipt once, pays the
recipient in USDC and pays any separate caller reward. Changing the caller
cannot redirect the charity payment.

## Threat Model and Attack Mitigations

- Show voters the program deployment, instance, upgrade and configuration
  authorities, internal keeper access policy (dedicated registered keeper vs.
  open crankers, and who can rotate it), destinations, maximum USDC exposure
  and fulfillment terms. A provider can exhaust its authorized cap. Keep grants
  small and time-bound.
- Verify the installation generation, deployment and current spending rules on
  settlement. Reinstallation requires fresh authorization. Reject stale calls
  and allow revocation even when provider hooks fail.
- Enforce any internal `registered_keeper` check on-chain inside the provider
  program so unauthorized callers are rejected, while bounding keeper rotation
  or open-cranker fallback to the automation's authorized governance/provider
  path. Neither a registered keeper nor an open cranker gains pool membership,
  voting, or direct pool treasury access.
- Bind provider operations to stable business events. Changing request IDs or
  policy revisions cannot replay a booking or receipt. External events and
  indexer notifications are hints, never sufficient payment authority.

## Invariants and Properties

- An installation, registered keeper, open cranker or claimant gains no pool
  membership, votes or direct pool treasury access.
- ComFi is keeper-agnostic: keeper selection, caller authorization and keeper
  rotation (dedicated registered keeper vs. open crankers) live strictly inside
  each automation program, never in ComFi core state or installation records.
- A provider crank spends only provider-controlled funds. Pool debits follow
  the USDC withdrawal rules. Locked, rolling or closing pools cannot be bypassed
  through automation calls.
- The pool maintains no automation SOL vault, allowance or conversion service.
  Providers manage any service-specific SOL needs independently as an internal
  implementation detail.

## Consequences

Providers can share the same pool interface while choosing their own schedules,
evidence, incentives and keeper access model — adopting a dedicated registered
keeper for predictable contention-free execution (accepting operator liveness
and key-rotation responsibility) or open crankers for permissionless fallback
liveness — without coupling ComFi's core protocol to either choice. Providers
must arrange funding in advance and handle unavailable member settlement.
Members evaluate provider risk before granting access and can revoke future
spending.

## Implementation References

- [ComFi automations](../src/automation.rs) and [entrypoint](../src/lib.rs)
  have already retired and removed the earlier pool automation SOL vault, SOL
  policies, SOL governance actions, pull instructions and SOL settlement
  accounts, while preserving the [USDC withdrawal rules](../src/pool.rs)
  (`request_automation_withdrawal`, `execute_automation_spender_limit`,
  `spend_automation`), deployment slot checks,
  [proposal electorate at rollover](../README.md#proposal-electorate-at-rollover)
  and revocation.
- [Reference automations](../../reference-automations/src/lib.rs)
  (`comfi/weekly-booking@1` and `comfi/receipt-reward@1`),
  [web adapters](../../../apps/web/src/automation-deployers.ts), the
  [automation keeper](../../../scripts/automation-keeper.mjs) and
  [localnet E2E verification](../../../scripts/verify-automation-localnet.mjs)
  already implement instance-authority-owned USDC accounts, funded-member
  settlement via `spend_automation`, atomic execution cranks
  (`crank_weekly_booking`, `crank_receipt_reward`) with Ed25519 provider
  commitments and optional USDC caller rewards.
- Adding optional internal `registered_keeper` selection, on-chain enforcement,
  keeper rotation, open-cranker fallback and matching keeper/UI/E2E support in
  the reference automations is tracked in the
  [implementation backlog](../../../TASKLIST.md).
