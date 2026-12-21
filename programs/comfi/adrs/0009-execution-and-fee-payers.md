# ADR 0009: Execution, Fee Payers and Crank Rewards

## Status

Accepted — 2026-12-21. This is the execution and fee-payer model for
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
we choose caller-funded transactions and permissionless execution of bounded
work with optional governance-set USDC rewards. For automations, ComFi stays
keeper-agnostic: each automation decides internally whether execution is
restricted to a dedicated registered keeper or left open to any cranker, with
callers fronting SOL and optional USDC rewards paid from the automation's own
USDC balance.

## Decision Outcome

A **crank** is an instruction that advances eligible on-chain work —
permissionless for ComFi pool operations, and either restricted to an
automation's internally registered keeper or open to any cranker for automation
operations. A **keeper** is an off-chain process that finds and submits that
work. Any eligible wallet can submit the same instruction manually. The
respective program determines who may call, what is due and what may change.
Paying fees grants no authority over funds.

| Operation | Who authorizes the effect | Who supplies SOL for fees and new accounts | USDC source |
| --- | --- | --- | --- |
| Create a pool, join, contribute, propose or vote | The required wallet signer and pool rules | The initiating user | Personal wallet for deposits and applicable charges; optional one-time USDC enrollment reward from a dedicated pool USDC budget |
| Execute an approved pool action (`finalize_proposal`, `execute_*`, `tally_closure_claims`, eligible approved withdrawals) | The proposal and the instruction's executor rules | Submitting wallet | Pool treasury for authorized spending and optional governance-approved caller reward |
| Advance a pool cycle | Pool program checks time, cycle and cursor | Any cranker, including a member | Optional governance-approved pool reward |
| Request automation funding | Provider program signs through the instance authority PDA | Calling wallet or provider keeper | No transfer at request time |
| Settle an automation withdrawal | Funded member executes under the applicable cap or approval | Executing member | Pool USDC treasury |
| Run a funded automation | Provider program validates its internal keeper policy (registered keeper or open crankers), the operation and any required evidence | Registered keeper (if configured by the automation) or any cranker | Automation's own USDC for service costs and optional rewards |

The submitter supplies SOL up front, including any required account creation
funding. [Solana charges fees even on failed execution](https://solana.com/developers/docs/core/fees/fee-structure).
A reward is a price for successful work. It does not track actual fees, priority
bids or SOL prices. Rent-exempt balances on program accounts remain protected.
There is no operating SOL balance on the pool, including for rollovers,
automations or enrollment. Sponsored enrollments associate a new member account
with its sponsoring pool as a one-time operation and pay a small USDC reward
from a dedicated USDC budget while the joining member fronts SOL fees and
account setup rent. USDC ↔ SOL conversions are confined to user wallets and
provider automations (which may hold SOL purely as an implementation detail for
SOL-native interactions).

### Pool progress

Rollover lamport reimbursement is retired. `roll_cycle` and other bounded pool
execution operations (`finalize_proposal`, proposal `execute_*` instructions,
`tally_closure_claims`, and eligible approved withdrawal settlements) may offer
an optional fixed USDC caller reward approved by governance, defaulting to zero.
For `roll_cycle`, bound total payout per pool and ending cycle even if rollover
spans multiple transactions, paying at most once on completion to the successful
cranker's verified USDC account. Intermediate batches can be advanced by members
or keepers without a reward. Show this distinction before submission.

Only spend authorized, unencumbered treasury funds. Preserve member surplus,
eviction escrow, refunds and closure claims. Record any reward as a pool
expense, and prevent duplicate payouts on retries or concurrent callers. Do not
enable positive rewards until the accounting enforces these constraints. A
caller must be able to complete rollover or other pool execution operations
without claiming a reward, including during automatic closure or when funds are
insufficient. An unpaid execution creates no deferred claim. Members remain
responsible for advancing their pool when no keeper volunteers.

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
request, but cannot bypass member settlement. Providers must monitor balances
and request funds in time for a member to act. If funding is unavailable, expose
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
- Bind a pool reward to the ending cycle (or target pool operation) and an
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
  rules. Optional governance-set USDC caller rewards for `roll_cycle` and other
  pool execution operations (`finalize_proposal`, proposal `execute_*`,
  `tally_closure_claims`, and eligible approved withdrawal settlements) remain
  tracked in the [backlog](../../../TASKLIST.md).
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
  `roll_cycle` and still contains stale lamport-reimbursement log messaging;
  updating it alongside console and web views for USDC execution rewards,
  reconciliation and additional pool execution operations is tracked in the
  [backlog](../../../TASKLIST.md).
