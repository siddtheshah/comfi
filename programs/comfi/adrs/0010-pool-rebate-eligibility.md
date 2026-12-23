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

An instruction name alone cannot settle eligibility. Both an individually
approved withdrawal and a discretionary spend under a cap can use `spend`.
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

Anyone choosing a separate execution path pays for that transaction. For
example, a funded member settling an approved withdrawal separately pays
the fees and receives no rebate. The same work performed during rollover
counts toward the shared rebate. A standalone instruction bundled alongside
`roll_cycle` remains separate.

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

Eligible work may wait for a rollover. Preserve unpaid progress and
authorized standalone paths for time-sensitive work. Enrollment incentives
and provider-funded automation rewards retain their separate budgets.

## Implementation References

[Pool logic](../src/pool.rs) already resolves some proposals at rollover.
It still handles proposal execution and withdrawal settlement separately.
`tally_closure_claims` runs after closure, when ordinary rollover is blocked.
These operations need a rollover path that preserves their preconditions
before they can contribute to a rebate. The existing standalone calls pay
no rebate.
