# ADR 0009: Execution, Fee Payers and Crank Rewards

## Status

[ADR 0012](0012-wallet-onboarding.md) supersedes the USDC enrollment incentive. The descriptions below document the prior reward flow. Member-paid SOL remains in effect.

Accepted — 2026-12-21. Revised 2026-12-23 to limit pool rebates to cycle rollover.
[ADR 0010](0010-pool-rebate-eligibility.md) defines which pool work qualifies.
This is the execution and fee-payer model for
[pool automations](0007-pool-service-automations.md) and
[member wallets](0008-wallet-funding-and-onboarding.md). Core SOL-vault,
rollover-reimbursement, and SOL enrollment retirements have landed; remaining
work is tracked in the [backlog](../../../TASKLIST.md).

## Context and Problem Statement

A due date does not submit a Solana transaction. A caller must notice the work,
submit it and supply a fee payer with SOL. Pools account for contributions and
spending in USDC. Automation instances can hold USDC without belonging to a
member or controlling a wallet that can initiate transactions.

## Decision Drivers

Keep member consent explicit, protect pool funds, keep ComFi keeper-agnostic,
and allow pool operations to continue without a privileged operator, a pool SOL
reserve or an exchange rate while letting each automation choose its own keeper
access policy internally.

## Considered Options

Pool-funded SOL allowances require someone to buy SOL and replenish each
budget. Requiring ComFi itself to register or enforce automation keepers would
couple the core protocol to provider operational choices. For pool operations,
the initiator pays for each transaction. The pool pays its governance-set
USDC rebate only through cycle rollover. For automations, ComFi stays
keeper-agnostic: each automation decides internally whether execution is
restricted to a dedicated registered keeper or left open to any cranker, with
callers fronting SOL and optional USDC rewards paid from the automation's own
USDC balance.

## Decision Outcome

A pool **cranker** submits `roll_cycle`. Any wallet can do this, including a
nonmember. A **keeper** is an off-chain process that finds and submits due work.
An automation may restrict its own cranks to a registered keeper. Paying fees
grants no authority over funds.

| Operation | Who authorizes the effect | Who supplies SOL for fees and new accounts | USDC source |
| --- | --- | --- | --- |
| Advance a pool cycle with `roll_cycle` | Pool program checks time, cycle and cursor | Cranker submitting the batch | Pool treasury for the optional completion rebate |
| Opinionated actions and standalone execution outside `roll_cycle` | Required signers and existing instruction rules | Initiator of each transaction | Only the underlying authorized transfer, if any. No pool rebate. |
| Run a funded automation | Provider program validates its internal keeper policy (registered keeper or open crankers), the operation and any required evidence | Registered keeper (if configured by the automation) or any cranker | Automation's own USDC for service costs and optional rewards |

The submitter supplies SOL up front, including any required account creation
funding. [Solana charges fees even on failed execution](https://solana.com/developers/docs/core/fees/fee-structure).
The pool holds no operating SOL balance. Rent-exempt balances remain protected.
USDC ↔ SOL conversions are confined to user wallets and provider automations.

### Paying the cranker through `roll_cycle`

[ADR 0010](0010-pool-rebate-eligibility.md) classifies both the pool's own
logic and fulfillment of approved proposals as eligible work. Schedule these
steps in `roll_cycle` when due, preserving all authorization and timing checks.
They share a single rollover rebate.

Governance sets a USDC rate per [completed operation](0010-pool-rebate-eligibility.md#counting-completed-operations)
and a maximum rebate per cycle. Both default to zero. Snapshot the ending
cycle's settings before applying incoming configuration. A busier cycle
then pays more at the same rate, up to the spending limit.

`rebate = min(cycle_cap, rate_per_operation × completed_operations)`

Calculate in atomic USDC units using checked, widened arithmetic. Neither
SOL prices nor transaction fees affect the rate. Pay the full calculated
amount only if unencumbered funds cover it after withdrawal settlement.
Otherwise complete unpaid. Pay at most once per pool and ending cycle,
atomically on completion, to the completing cranker's verified USDC account.
Earlier batches contribute work to the count but receive no separate payout.
Show the estimate and this payment rule before submission.

Record the rebate as a pool expense using only authorized, unencumbered
treasury funds after the collective withdrawal funding check. Under
[ADR 0010](0010-pool-rebate-eligibility.md#settlement-order-at-the-end-of-cycle-n),
share the benefit of each paid rebate and approved payment equally across
the ending cycle's funded members. Protect surplus, escrow, refunds and closure
claims before enabling payment. Follow the [reservation and claim order in ADR 0010](0010-pool-rebate-eligibility.md#fixing-the-rebate-before-claims).
Allow completion without payment, including
during automatic closure or when funds are insufficient. Unpaid completion
creates no deferred claim. Members can advance the pool if no keeper does.

### Initiator costs

The initiator pays SOL for opinionated actions such as proposing, voting or
requesting a withdrawal. Permitted standalone actions such as proposal
finalization, execution and closure tallies earn no rebate.

[One-time withdrawals](0010-pool-rebate-eligibility.md#one-time-withdrawals-settle-only-at-rollover)
settle exclusively in `roll_cycle`. The cranker fronts SOL. Successful
payments deliver the full amount without a settlement fee. A shortfall
fails all due withdrawals before closure. Each failed payment requires a
fresh proposal with zero votes when the next cycle opens. This also applies
to approved automation withdrawals. For automation funding requests the
calling wallet pays while the instance authority signs. A funded member
still pays for a separate `spend_automation` under a spending cap.

The [one-time enrollment incentive](0008-wallet-funding-and-onboarding.md)
uses its dedicated USDC budget. The joining wallet pays SOL and earns no
rollover rebate. Provider rewards for running a funded automation come from
the automation's own balance and follow its own execution policy.

### Automation progress

ComFi stays keeper-agnostic: ComFi neither stores, registers nor enforces an
automation's keeper address. Each automation decides its keeper access policy
internally:

- **Dedicated registered keeper**: the automation stores an optional internal
  `registered_keeper` (configured and rotated under the automation's own
  authority or governance rules) and rejects execution cranks from any other
  caller. This avoids caller contention and gives providers predictable
  execution under their own operational SLA, while making keeper availability
  and key rotation the provider's responsibility.
- **Open crankers**: the automation leaves its registered keeper unset (or
  imposes no caller restriction), allowing external crankers and members to
  compete for eligible work and provide fallback liveness even when the
  provider's keeper is offline.

In either mode, the provider defines the schedule, evidence, cutoff, reward and
stable operation identifier. It monitors due work, funds its own keeper wallet
when operating one and handles missed runs, retries and alerts. The provider
remains responsible for timely execution even at zero reward. A service that
needs SOL for its own SOL-native interactions manages that separately as an
internal implementation detail; the pool never supplies SOL.

An automation must secure funding before promising payouts. A spending limit
alone supplies no balance. A keeper (registered or open) can trigger a funding
request, but cannot bypass pool settlement rules. Providers must allow
time for rollover on one-time withdrawals or member action on capped spends.
If funding is unavailable, expose
the shortfall and defer or expire the operation according to its terms.

## Threat Model and Attack Mitigations

- Derive eligibility, amount and recipients from verified program state and
  evidence. A caller cannot choose the service beneficiary, inflate a reward,
  or claim another caller's work.
- When an automation configures an internal `registered_keeper`, enforce the
  caller check on-chain and reject unauthorized callers; restrict rotating or
  clearing the registered keeper to the automation's authorized path. Neither a
  registered keeper nor an open cranker gains pool membership, voting or direct
  pool treasury withdrawal authority.
- Bind a pool rebate to the pool and ending cycle and an
  automation reward to the instance and underlying business event. Changing a
  request ID, updating configuration or retrying cannot make the same completed
  work payable twice.
- Commit the on-chain effect, completion record and any claimed payout
  [atomically](https://solana.com/developers/docs/core/transactions). Reject
  early, duplicate and stale submissions. After an uncertain result, check
  signature status and the on-chain completion record before retrying.
- Off-chain fulfillment cannot be made atomic by a transaction. Providers
  reconcile it against confirmed records using the same operation identity.

## Invariants and Properties

- Execution — whether by an open cranker or an automation's internally
  registered keeper — conveys no pool membership, vote, delegation or treasury
  withdrawal right.
- ComFi stays keeper-agnostic: pool state and `AutomationInstallation` records
  hold no automation keeper address or caller allowlist; automations enforce any
  registered keeper policy internally.
- No pool holds an operating SOL balance or swaps USDC for SOL to pay network
  fees. Automations are funded in USDC only; any internal SOL balance for
  SOL-native service interactions is strictly provider-managed.
- Failed, unauthorized, duplicate and no-op calls earn nothing. Unrelated pools
  and installations cannot pay for one another's work.

## Consequences

Callers bear transaction costs and, under open cranks, contention risk. An open
crank provides permissionless access and fallback liveness, not a guarantee of
execution; a dedicated registered keeper avoids caller contention at the cost of
operator availability and key-rotation responsibility. Because ComFi stays
keeper-agnostic, providers can choose or switch between these models internally
without changes to ComFi or granting any keeper special pool spending rights.
Pool governance and providers can choose different incentives without sharing
budgets.

## Implementation References

- [Pool rollover and withdrawals](../src/pool.rs) and
  [automations](../src/automation.rs) have already retired `roll_cycle` lamport
  reimbursements and the pool automation SOL vault, SOL policies, pull
  instructions and SOL settlement accounts, while preserving funded-member
  automation USDC settlement (`spend_automation`) and pool USDC withdrawal
  rules. The USDC completion rebate for `roll_cycle` remains in the
  [backlog](../../../TASKLIST.md).
- [Sponsored enrollment](../src/enrollment.rs) already implements the simplified
  one-time USDC-reward enrollment model (`fund_enrollment`, `cancel_enrollment`,
  `sponsored_join_pool`) with member-fronted SOL fees and retired pool SOL
  enrollment budgets.
- [Reference automations](../../reference-automations/src/lib.rs), the
  [automation keeper](../../../scripts/automation-keeper.mjs), and
  [localnet E2E verification](../../../scripts/verify-automation-localnet.mjs)
  already implement instance-owned USDC funding, atomic execution cranks
  (`crank_weekly_booking`, `crank_receipt_reward`), optional USDC caller rewards
  and keeper reconciliation; adding optional internal `registered_keeper`
  configuration, enforcement, rotation and client/keeper support is tracked in
  the [backlog](../../../TASKLIST.md).
- The [pool cycle keeper](../../../scripts/crank-keeper.mjs) currently cranks
  `roll_cycle` and reports the cranker’s SOL balance change. Connecting the funding
  estimate and confirmed payout to keeper, console and web views for rebates,
  initiator costs and reconciliation is tracked in the
  [backlog](../../../TASKLIST.md).
