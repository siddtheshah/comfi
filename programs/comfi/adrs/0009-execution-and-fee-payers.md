# ADR 0009: Execution, Fee Payers and Crank Rewards

## Status

Accepted — 2026-12-21. This is the target model for [pool automations](0007-pool-service-automations.md)
and [member wallets](0008-wallet-funding-and-onboarding.md). [Implementation work](../../../TASKLIST.md)
is pending.

## Context and Problem Statement

A due date does not submit a Solana transaction. A caller must notice the work,
submit it and supply a fee payer with SOL. Pools account for contributions and
spending in USDC. Automation instances can hold USDC without belonging to a
member or controlling a wallet that can initiate transactions.

## Decision Drivers

Keep member consent explicit, protect pool funds and allow routine work to
continue without a privileged operator, a pool SOL reserve or an exchange rate.

## Considered Options

Pool-funded SOL allowances require someone to buy SOL and replenish each
budget. A single designated runner introduces a dependency on its availability.
We choose caller-funded transactions and permissionless execution of bounded
work, with optional USDC rewards and a provider responsible for scheduled service.

## Decision Outcome

A **crank** is a public instruction that advances eligible on-chain work.
A **keeper** is an off-chain process that finds and submits that work. A person
can submit the same instruction manually. The program determines what is due
and what may change. Paying fees grants no authority over funds.

| Operation | Who authorizes the effect | Who supplies SOL for fees and new accounts | USDC source |
| --- | --- | --- | --- |
| Create a pool, join, contribute, propose or vote | The required wallet signer and pool rules | The initiating user | Personal wallet for deposits and applicable charges; optional one-time USDC enrollment reward from a dedicated pool USDC budget |
| Execute an approved pool action | The proposal and the instruction's executor rules | Submitting wallet | Pool treasury only for authorized spending |
| Advance a pool cycle | Pool program checks time, cycle and cursor | Any cranker, including a member | Optional governance-approved pool reward |
| Request automation funding | Provider program signs through the instance authority PDA | Calling wallet or provider keeper | No transfer at request time |
| Settle an automation withdrawal | Funded member executes under the applicable cap or approval | Executing member | Pool USDC treasury |
| Run a funded automation | Provider program validates the operation and any required evidence | Any cranker, including the provider | Automation's own USDC for service costs and optional rewards |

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

Replace the current lamport reimbursement with an optional fixed USDC reward
approved by governance. Default to zero. Bound total payout per pool and ending
cycle, even if rollover spans multiple transactions. Pay at most once, on
completion, to the successful cranker's verified USDC account. Intermediate
batches can be advanced by members or keepers without a reward. Show this
distinction before submission.

Only spend authorized, unencumbered treasury funds. Preserve member surplus,
refunds and closure claims. Record any reward as a pool expense. Do not enable
positive rewards until the accounting enforces these constraints. A caller
must be able to complete rollover without claiming a reward, including during
automatic closure or when funds are insufficient. An unpaid rollover creates
no deferred claim. Members remain responsible for advancing their pool when
no keeper volunteers.

### Automation progress

The provider defines the schedule, evidence, cutoff, reward and stable operation
identifier. It monitors due work, funds its own keeper wallet and handles missed
runs, retries and alerts. External crankers can compete for eligible work.
The provider remains responsible for timely execution even at zero reward.
A service that needs SOL for its own purchases manages that separately.

An automation must secure funding before promising payouts. A spending limit
alone supplies no balance. A keeper can trigger a request, but cannot bypass
member settlement. Providers must monitor balances and request funds in time
for a member to act. If funding is unavailable, expose the shortfall and defer
or expire the operation according to its terms.

## Threat Model and Attack Mitigations

- Derive eligibility, amount and recipients from verified program state and
  evidence. A caller cannot choose the service beneficiary, inflate a reward,
  or claim another caller's work.
- Bind a pool reward to the ending cycle and an automation reward to the
  instance and underlying business event. Changing a request ID, updating
  configuration or retrying cannot make the same completed work payable twice.
- Commit the on-chain effect, completion record and any claimed payout
  [atomically](https://solana.com/developers/docs/core/transactions). Reject
  early, duplicate and stale submissions. After an uncertain result, check
  signature status and the on-chain completion record before retrying.
- Off-chain fulfillment cannot be made atomic by a transaction. Providers
  reconcile it against confirmed records using the same operation identity.

## Invariants and Properties

- Public execution conveys no membership, vote, delegation or withdrawal right.
- No pool or automation must swap USDC for SOL to pay network fees.
- Failed, duplicate and no-op calls earn nothing. Unrelated pools and
  installations cannot pay for one another's work.

## Consequences

Callers bear transaction costs and contention risk. An open crank provides
access, not a guarantee of execution. Providers can run their own keeper
without granting it special spending rights. Pool governance and providers
can choose different incentives without sharing budgets.

## Implementation References

[Pool rollover and withdrawals](../src/pool.rs) currently reimburse rollover
in available lamports and require a funded member for automation settlement.
The [cycle keeper](../../../scripts/crank-keeper.mjs) and
[reference providers](../../reference-automations/src/lib.rs) are starting
points for the changes tracked in the [backlog](../../../TASKLIST.md).
