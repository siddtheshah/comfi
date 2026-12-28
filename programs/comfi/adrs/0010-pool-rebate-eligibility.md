# ADR 0010: Pool Rebate Eligibility

## Status

Accepted — 2026-12-23. This decision defines which work qualifies for the
[rollover rebate in ADR 0009](0009-execution-and-fee-payers.md).
Implementation is tracked in the [task list](../../../TASKLIST.md).

## Context and Problem Statement

A member proposes a payment, other members vote, and someone transfers the
approved amount. The first two steps express choices. The last step carries
out a decision the pool has already made. Who should bear the cost of each?

## Decision Drivers

The pool should pay for carrying out its decisions and keeping its rules in
effect. Members should bear the cost of expressing their own preferences.

## Considered Options

The current `spend` instruction handles both individually approved
withdrawals and discretionary spending under a cap. A paid fast path would let
some recipients receive funds sooner by covering settlement costs.
Rollover gives every approved payment the same timing rule.
We classify the work by who determines the outcome.

## Decision Outcome

**Does the pool already determine what must happen, or is the caller making
a choice?** Apply this test to each operation, even when several share a
transaction.

| Class | Rule | Examples |
| --- | --- | --- |
| Rebate eligible | Fulfill an approved proposal exactly as authorized, or run the pool's own rules when due. | Apply an approved configuration, spending limit, admission or eviction. Settle an approved payment, finalize a vote, update funding status, check quorum or tally closure claims. |
| Opinionated | The initiator expresses a preference, exercises discretion or acts on their own behalf. The initiator pays, with no pool rebate. | Propose, vote, join, contribute, pause, leave, request a withdrawal, choose a payment under a spending limit or claim a personal refund. |

For example, if the pool approves a **100 USDC limit**, applying that limit
qualifies. Spending 40 USDC under it is the spender's choice. If the pool
instead approves **a specific 40 USDC withdrawal**, transferring exactly
that amount to the recorded recipient qualifies. Requesting the payment and
voting on it remain opinionated. The same rule applies to pool funding of
an automation.

### Execution and payment

Schedule eligible work in `roll_cycle` when it becomes executable. Each
cranker fronts SOL for their batch. The cranker who completes the rollover
can receive one optional USDC rebate for the pool and ending cycle under
[ADR 0009](0009-execution-and-fee-payers.md).

### Counting completed operations

Apply one governance-set rate to each unit below. Add the units across all
batches and apply the cycle cap once at completion. This lets the reward
grow with membership and proposal activity without changing the rate.

| Work completed inside `roll_cycle` | Units |
| --- | --- |
| Advance the cycle, including the electorate snapshot and quorum check | One per completed cycle |
| Process member funding, status or departure | One per member processed, regardless of how many fields change |
| Finalize a vote | One per proposal resolved, whether passed or rejected |
| Execute an approved action | One per action completed. An approved withdrawal counts once when paid, including its transfer and accounting. |
| Tally closure claims | One per member tallied |

Finalization and execution are separate operations. Count each only in the
rollover that performs it. For example, paying a withdrawal finalized in
an earlier cycle adds one unit. Failure handling, including automatically
reproposing a failed payment, adds no units. This avoids paying for repeated
failed attempts. Opinionated and standalone actions remain excluded.

The program counts committed work from its own progress records. Advance
the count atomically with the corresponding work. Resubmitting accounts,
retrying a batch, splitting transactions, switching crankers or adding
unrelated instructions cannot increase the total. No-op calls earn nothing.

### One-time withdrawals settle only at rollover

A one-time withdrawal is a specific request approved by an
`ApproveWithdrawal` proposal, whether for a member or an automation.
**Only `roll_cycle` may pay it.** Approval leaves the request pending.
At the first eligible rollover after the timelock and cycle delay have
elapsed, include the request in the funding check below. For each successful
payment, transfer the full amount to the recorded recipient, mark the request
spent and mark the proposal executed in one atomic operation.

The withdrawer waits for rollover but pays no settlement fee and need not
submit a second transaction. A successful 40 USDC payment delivers 40 USDC, even if
the cranker rebate is zero. The initiator still pays to submit the request
and each voter pays to vote.

Reject standalone settlement through `spend` or `spend_automation`, even
when bundled with `roll_cycle`. Spending under a cap remains discretionary
and initiator-paid. Other permitted standalone actions earn no rebate.

### Settlement order at the end of cycle N

1. **Fix the accounting basis.** Snapshot the funded members of cycle N
   before updating funding, applying departures or admitting new members.
   Those members bear the cost of approved withdrawals and the cranker
   rebate actually paid. Tally each expense equally as benefit across all
   of them, including any funded requester. Voting eligibility is irrelevant.
   A member leaving at this boundary still shares the expense. Someone first
   funded in N+1 does not. Preserve this basis through the final batch.
2. **Check the entire withdrawal total before transferring anything.**
   Count each distinct approved member or automation request due at this
   boundary once. Compare their sum with spendable pool funds after protecting
   surplus, escrow, refunds and existing claims. If the total exceeds those
   funds, fail **every** due withdrawal. Pay no withdrawals, record no
   withdrawal benefit and continue rollover. Never select winners by account order,
   split payments or pay an earlier batch before the check is complete.
3. **Settle and account.** If funds suffice, reserve the full total across
   batches and recheck each payment's authorization and destination.
   Record each success or verified failure exactly once. The optional
   cranker rebate uses only remaining unencumbered funds and cannot cause a
   withdrawal shortfall. Charge no benefit for a failed payment or an unpaid
   rebate. A cranker receives USDC while the members' benefit entries are
   accounting records used in the closure calculation.
4. **Resolve withdrawals before closure.** Both voted and automatic closure
   must wait for all due outcomes. A separate close call cannot bypass this
   order. Use post-settlement balances and benefits for closure claims.
   Preserve the timelock and cycle delay on approvals that are not yet due.
   Before closing, record a final outcome and reason for every unpaid
   approval, including those still under timelock. There is no N+1 vote
   in a closed pool.

### Operational funding

Use the pool's existing USDC vault. Governance sets the rate and cap in
atomic USDC units. Both start at zero. Freeze them for cycle N before
applying any changes for N+1. Crankers supply their own SOL for fees and
rent even when the pool pays no rebate.

At the cutoff, compute the following amounts in atomic units.

```text
headroom = min(vault balance − non-conferred capital, conferred capital)
spendable = max(0, headroom − other reserves)
```

Non-conferred capital already includes eviction escrow. Other reserves
cover only fixed obligations still included in both sides of the minimum,
such as an outstanding refund that has no other protection. Deduct each
obligation once. A departed member's positive net contribution is a weight
for dividing the junior balance at closure, not a fixed USDC debt. Never
spend against a finalized closure balance. With no funded members in N,
set spendable to zero. Due payments then fail and rollover completes unpaid.

Use the frozen budget throughout the boundary. Deposits, newly conferred
capital and unsolicited vault credits during processing cannot enlarge it.
Sum the distinct due amounts with checked widened arithmetic. If they fit,
hold the full sum until every request has an outcome. Release any unused
reservation only after verified failures. If they do not fit, reserve zero
and fail the entire set. In either case subtract only successful payments
from spendable before considering the rebate.

### Fixing the rebate before claims

1. Resolve withdrawals and other actions with uncertain outcomes. Determine
   whether the pool will close, including the result of the quorum check.
   Preserve the ending membership and stage departures. Do not finalize
   their claim weights yet.
2. Freeze the exact list of remaining mandatory work from program state.
   Include each remaining member update, required closure tally and the
   cycle advance once. Count tally entries even when their claim weight
   will be zero. The rebate amount cannot change which entries must be
   processed. Planning passes earn no units.
3. Add these required units to the completed count. Compute
   `min(cap, rate × units)` using a widened product. Reserve the full
   result if it fits the remaining budget, otherwise fix the rebate at
   zero. Persist the decision across batches. A one-unit shortfall pays
   zero and creates no debt.
4. Stage claim weights using the benefit index after successful payments
   and the reserved rebate. For each expense add
   `floor(amount × BENEFIT_SCALE / funded_members_in_N)` to the index.
   Preserve fractional accrual through the existing member index. Use the
   vault balance net of the reserved rebate for the closure snapshot.
   Keep refunds and claims inaccessible until completion.
5. Verify the actual committed count matches the plan and all cursors are
   exhausted. Atomically pay any reserved rebate to the completing
   cranker's verified USDC account, commit the expense, publish the staged
   claims and record completion. A bad payout account or interrupted batch
   leaves the same reservation for retry by any cranker. It cannot turn a
   funded plan into unpaid completion or change claim weights.

A standalone close must first finish any due boundary. If it closes between
boundaries, tally against the existing balances without another cycle
advance or rebate. Preserve the last rollover payment record.

The [client estimate](../../../apps/shared/rollover-funding.ts) assumes
all due requests without a verified failure succeed. Only the program's
completion record confirms a payout.

### Failed payments require a fresh vote

When N+1 opens, the pool automatically creates exactly one new proposal per
failed payment, including every payment in a collective shortfall. Preserve
the same immutable withdrawal terms, including requester, amount, recipient
and justification. Link the attempts and retire the old approval. Use a new
proposal ID, zero yes and no votes, fresh vote receipts and a new voting
window **starting in N+1**. Previous voters can vote again. Require fresh
approval and all execution checks before any later payment. Repeat this rule
on each failed attempt. The requester need not resubmit.

Only a verified payment failure triggers a new proposal. An approval waiting
on its timelock is still pending. A missing account, interrupted batch or
uncertain transaction requires reconciliation and resumption of the same
attempt. Rejected proposals do not trigger a fresh vote.

### Example

Cycle 7 has four funded members. Rollover processes those four members,
finalizes one unrelated vote and has two previously approved withdrawals
due for 60 and 50 USDC. Suppose the rate is 0.25 USDC per operation and
the cap is 3 USDC. These values illustrate the calculation.

| Spendable funds | Withdrawal outcome | Completed operations | Cranker rebate |
| --- | --- | --- | --- |
| 100 USDC | Both fail. If cycle 8 opens, both return for fresh votes. | 6 (cycle, four members, one vote finalized) | 1.50 USDC |
| 110 USDC | Both settle in full. | 8 (including two payments) | 0 USDC because no funds remain |
| 112 USDC | Both settle in full. | 8 | 2 USDC |

In the last row each cycle 7 member records 28 USDC of benefit, including
0.50 USDC for the rebate. At the same rate, 16 completed operations would
reach the 3 USDC cap, assuming enough funds remain.

### Rollover storage and rollout

No pools have been deployed on mainnet. Release ADR 0010 on fresh
deployments and regenerate development fixtures with matching IDLs and
decoders. Pool migrations, legacy rollover recovery and backward-compatible
account decoding are outside the rollout scope.

Store rollover progress in a PDA keyed by the pool. Pool account layouts
may change with the corresponding updates to clients and fixtures.
Store withdrawal outcomes separately, keyed by the approval proposal. A
failed outcome links to its successor proposal when one is created. Vote
receipts remain scoped to the proposal ID.

Use the pool's `next_proposal_id` as the upper bound of the inventory.
Member and automation proposals allocate contiguous IDs from the same
counter. Initialize the next unindexed ID to zero and the paged inventory
of unresolved IDs to empty. At each rollover, scan the new ID range in
bounded batches and revisit the unresolved list. Skip terminal proposals
after reading their state and retire their
entries during the scan so ordinary rollovers do not repeat all proposal
history. Standalone finalization or execution between rollovers is picked
up from the proposal's latest committed state. Persist each cursor advance
with the corresponding inventory changes.

Each batch must supply the next expected proposal account. Derive its
address from the pool and ID, and verify ownership, the account type, the
stored ID and the pool. Observe active proposals in ascending ID order.
For withdrawal funding, deduplicate by request PDA. Process each verified
request once, and resolve other approvals for that same request without a
second transfer or successor. A missing or mismatched account leaves the
cursor at the same item. The program completes the scan only after it
reaches the captured upper bound and visits every previously indexed
unresolved entry, including work that remains pending for a later cycle.

At the first batch of a boundary, persist the ending cycle, cutoff time,
electorates, funded member count, active rule settings and proposal upper
bound. Hold that snapshot until the final batch, including when the member
cursor is empty. A proposal first made executable during the rollover
uses the captured finalization time for its timelock. Waiting between
batches cannot make new work due at that boundary. Conflicting instructions
must validate the canonical progress account before mutating the pool or
its proposal, member and withdrawal records.

The submitting cranker supplies rent for rollover progress, inventory pages,
and the records and proposal accounts created during rollover. Reuse the
progress account and inventory storage. Rent remains separate from the USDC
rebate. Persist the last completed cycle and its payout outcome so restarting
the process cannot pay it again. Keep electorate snapshots and closure
claim records available for the operations that rely on them.

Ship rollover-only settlement with its instruction accounts, planner and
keeper. On fresh pools, verify empty inventories, interrupted inventory
scans, concurrent crankers, proposal transitions between rollovers and
approvals that remain pending across cycles.

## Threat Model and Attack Mitigations

- Derive the effect from the approved proposal or pool state. Verify the
  target, amount, recipient and configuration as applicable. A cranker
  cannot substitute their own terms or turn a spending cap into approval
  for a particular withdrawal.
- Preserve signer requirements, timelocks, execution cycles, pool locks
  and replay protection. A vote can be finalized at one boundary while
  execution must wait for a later one. Cranking grants no spending rights.

## Invariants and Properties

The same pool state and approved inputs must produce the same authorized
effect for any eligible executor. Approval never retroactively earns the
proposer, voters or requester a rebate.

## Consequences

Show each withdrawal as pending until its outcome is confirmed. Show the
failure reason and link to the fresh vote when one exists.
There is no paid option to accelerate settlement. Enrollment incentives
and provider-funded automation rewards retain their separate budgets.

## Implementation References

[Inventory and payment processing](../src/rollover.rs) freezes the boundary,
resolves votes, settles approved withdrawals and links verified failures to
their outcomes. [Settlement](../src/settlement.rs) executes the remaining
[governance actions](0010-governance.md), plans the rebate, tallies closure
claims and pays the completing wallet. [Pool logic](../src/pool.rs) applies
member updates and handles standalone closure between boundaries. Standalone
calls earn no rebate.

The [shared planner](../../../apps/shared/rollover-inventory.ts) resumes from
confirmed cursors. See the [program guide](../README.md#rollover-funding-and-proposal-inventory)
for account order and the [task list](../../../TASKLIST.md) for verification.
