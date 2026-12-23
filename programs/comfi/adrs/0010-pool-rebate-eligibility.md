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
[ADR 0009](0009-execution-and-fee-payers.md). Completing more proposals
does not multiply the rebate.

### One-time withdrawals settle only at rollover

A one-time withdrawal is a specific request approved by an
`ApproveWithdrawal` proposal, whether for a member or an automation.
**Only `roll_cycle` may pay it.** Approval leaves the request pending.
At the first eligible rollover after the timelock and cycle delay have
elapsed, the pool transfers the full approved amount to the recorded
recipient and marks the request spent and the proposal executed atomically.
Recheck authorization, available funds and pool protections before transfer.

The withdrawer waits for rollover but pays no settlement fee and need not
submit a second transaction. A 40 USDC approval delivers 40 USDC, even if
the cranker rebate is zero. The initiator still pays to submit the request
and each voter pays to vote.

Reject standalone settlement through `spend` or `spend_automation`, even
when bundled with `roll_cycle`. Spending under a cap remains discretionary
and initiator-paid. Other permitted standalone actions earn no rebate.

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

Show approved one-time withdrawals as pending until the transfer confirms.
There is no paid option to accelerate settlement. Enrollment incentives
and provider-funded automation rewards retain their separate budgets.

## Implementation References

[Pool logic](../src/pool.rs) already resolves some proposals at rollover.
It still handles proposal execution and withdrawal settlement separately.
`tally_closure_claims` runs after closure, when ordinary rollover is blocked.
The [backlog](../../../TASKLIST.md) tracks moving these operations into
rollover and removing standalone settlement for one-time withdrawals.
Existing standalone calls pay no rebate.
