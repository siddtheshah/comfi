# ADR 0011: Rollover liveness and conditional proposals

## Status

Proposed — 2026-12-29. This document describes a protocol change. The current
program still follows [ADR 0010](0010-pool-rebate-eligibility.md) and its
[governance rules](0010-governance.md).

## Context and Problem Statement

Today, a failing automation can hold the action cursor indefinitely. Retrying
the same call leaves the same cursor and frozen cutoff. A corrective vote,
an uninstall and even an approved closure can all be waiting behind it.
A second failure mode occurs when rollover completes but the new rules
make it impossible to fund a voter who could repair them.

## Decision Drivers

- Unrelated work must progress even if an external program never cooperates.
- Voters must know which actions depend on one another, how long approval
  lasts and whether a failure can hold the boundary open.
- A valid decision to close must take effect even if the cycle never advances.
- Preserve committed transfers, protected capital and fair closure accounting.

## Considered Options

A single ordered queue gives every provider a veto. Letting a cranker skip
any failed transaction gives the cranker a veto instead. Counting failed
transactions cannot establish failure because a reverted transaction leaves
no durable counter. Use explicit execution terms, independent work records
and a separate instruction for voted closure.

## Decision Outcome

### What voters approve

Bind the following fields to the immutable proposal before voting. Resolve
pool defaults at creation and display the effective terms in every client.
Standalone execution must enforce the same conditions and consume the same
approval. No caller may change policy after a vote.

| Field | Meaning | Default |
| --- | --- | --- |
| `requires` | Bounded list of earlier proposal IDs in this pool that must all have succeeded | Empty |
| `blocking` | Whether unresolved execution can hold normal cycle completion | False |
| `defer_until` | Last eligible cycle for the same approval, or absent for a non-deferrable action | Absent |
| `repropose_after` | Positive number of cycles after terminal failure before a fresh vote may open, or `Never` | One for withdrawals, `Never` otherwise |

All numeric windows have finite protocol bounds. Reject unsupported
combinations before voting. Only action types expressly allowed by the
program may block, and voters must approve that flag at the pool's critical
configuration threshold or higher. Initially allow only configuration changes
to block. A blocking action has a finite on-chain deadline and cannot defer
to a future cycle while holding the current one open. Closure has fixed
rules below and cannot be made conditional, deferrable or subject to a veto.

### Antecedents and ordering

Require distinct, lower IDs and validate pool identity, account address
and execution phase at creation. Reject forward references and dependencies
on closure. A later phase cannot supply a prerequisite for an earlier phase
at the same boundary. For example, a withdrawal can require an installation
completed before the payment phase. It cannot require an installation first
scheduled after that payment.

Evaluate once at each eligible decision point using committed receipts in
phase order, then ascending proposal ID within a phase. Only `Executed`
satisfies a requirement. A passed vote, a deferred action and a replacement
proposal do not. For a configuration, distinguish staging from activation.
An action requiring active rules must name the applied configuration version
and wait until that version is live. Superseded versions fail that condition.

A rejected, failed, expired or superseded antecedent fails its dependent
immediately. A still-pending antecedent is unmet. Fail the dependent unless
it can defer under the table below. Record the reason and antecedent ID.
Never silently substitute a successor. A permanently impossible condition
requires a new proposal with revised terms and cannot auto-repeat.

### What happens at the boundary

First apply the existing vote, lock, execution-cycle and timelock rules.
Waiting for initial eligibility is not an execution failure. Freeze the
eligible work set and its deadlines. Advancing the scan cursor records
the disposition of each item independently of executing its effect.

| Observation | Required disposition |
| --- | --- |
| Effect committed | Record `Executed` once and release its reservation. |
| Verified permanent failure | Record `Failed` with reason, or `Superseded` for stale authority. Continue. |
| Pending prerequisite or temporary unavailability at disposition | If deferrable and before the last cycle, record `Deferred` for the next cycle. Otherwise fail. |
| Explicit blocker still within its execution window | Continue independent work. Hold only the transition that requires its result. At expiry fail it and release the hold. |
| Wrong or missing accounts, low compute, reverted call or uncertain confirmation | No evidence of failure. Reconcile committed state and retry. No caller-selected skip. |

A deferral keeps the original vote, terms and expiry. Recheck authority,
conditions, available funds and live deployment on every attempt. Expire
overdue deferrals even if the pool was locked. A non-deferrable action has
only its first eligible window. A failed action never executes under its old
approval. A blocker cannot force an unmet condition to become true.

**Separate execution from progress.** Use bounded, permissionless instructions
for individual effects. Commit the effect and its receipt atomically.
Never run untrusted provider code inside the instruction that advances a
mandatory cursor. Publish a deterministic opportunity to execute each due
effect before its disposition, with a protocol minimum window visible to all
crankers. Anchor windows to scheduled boundary time or persisted eligibility,
using live chain time for timeout even when the voting cutoff is frozen.
Retries cannot reset a window. Run independent attempts concurrently where
account locks permit. Use one shared deadline per phase, never serial
per-item waits.

At the ordinary phase cutoff anyone can settle an unresolved non-blocking
item without calling the provider. Use the temporary-unavailability rule
above and record `WindowElapsed`, not a claim that the provider failed.
Only an explicit blocker can extend the ordinary schedule. Give actions
newly eligible too late for a full window their first window at the next
scheduled boundary. Never postpone an already published window this way.
A delayed cranker may miss the opportunity to execute. This trade-off must
be visible to voters. No administrator or failed-transaction proof is needed.

**Preserve settlement.** Evaluate withdrawal conditions before admission
to the collective funding check. Keep ADR 0010's all-or-none shortfall,
full payments, ending electorate and benefit basis. A shortfall fails the
whole due set. Release unpaid reservations exactly once on failure or
deferral and reserve afresh on re-entry. Count only committed eligible work.
Keep the rebate zero if unfundable. Once included in claim weights, protect
a funded rebate as a separate liability payable once to the recorded
completing cranker. A failed payout must not prevent publication or reduce
member balances twice.

Mandatory accounting checks are explicit safety barriers. Never skip an
unbalanced ledger, missing canonical history or an incomplete member tally
to publish a normal cycle. Make these checks resumable in bounded batches.
Reject actions that cannot fit individually, zero funding obligations and
settings outside tested timing and arithmetic bounds. Validate at creation
and activation, retaining the last valid rules on verified invalid updates.
A failed validation must not require a corrective vote to finish rollover.

### Re-proposal is a new decision

For a retryable terminal failure in cycle N with delay D, store a unique
successor entitlement due at N+D. Anyone may materialize it once, outside
mandatory rollover, when the pool is open and the vote can start. If late,
use the first available full voting window. Preserve the action, conditions
and retry policy, link the predecessor, issue a new ID and zero votes, and
apply current voting rules and fresh execution delays. Express deferral
duration relative to the new eligibility window. Never extend an expired
provider authorization. A revised authorization requires a new submission.

Repeat the schedule after each approved attempt fails. No automatic successor
for a rejection, stale authority, impossible dependency, pending deferral,
ambiguous transaction or closing pool. Scheduling and retries earn no
execution rebate. Failure to fund successor rent cannot stall rollover.

For example, an invocation requires successful installation #41. With
eligibility in cycle 8 and deferral through 9, it waits in 8 if #41 is still
pending. If #41 succeeds but invocation remains unavailable through 9,
a delay of three opens a fresh vote no earlier than cycle 12. If #41 was
rejected, the invocation fails and requires revised terms.

### Voted closure always takes effect

Provide a permissionless `actuate_voted_close` instruction valid in every
phase, including before indexing, during partial member processing and
while locked. It takes the pool, canonical close proposal and the bounded
vote evidence required for that proposal. It never traverses the work queue,
calls a provider, transfers tokens or requires a new vote.

1. Verify pool binding and a valid passed close vote. Accept an existing
   approval or finalize the vote directly under its original threshold,
   electorate and voting mode. Persist the required electorate before any
   member mutation. If rollover never started, derive it from the unchanged
   ending pool when due. Preserve historical snapshots for delayed votes.
   A frozen cycle must not prevent a deadline vote from ending. Bind a
   wall-clock fallback deadline at creation and stop accepting votes at
   that deadline if advancement stalls. Never infer approval from inactivity.
2. **Immediately latch the decision irreversibly.** Seal the pool against
   new spending, governance, retries and further normal rollover writes.
   Record the winning proposal and committed progress atomically. Duplicate
   calls and other passed close votes converge on the same closure. Every
   competing instruction checks the seal before committing.
3. Preserve the approved notice period before distributions. At approval
   fix a finite timestamp for the remaining cycle delay using the frozen
   cycle duration and take the later of that time and the ordinary timelock.
   Credit time already served. No further cycle increments are required.
   The pool is already closing while this clock runs.
4. Reconcile in permissionless batches from committed receipts and saved
   member state. Keep paid withdrawals final. Cancel uncommitted effects,
   mark unpaid approvals `PoolClosed`, release their holds once and suppress
   successors. Preserve escrow, surplus and committed benefits. Journal
   member changes before each batch so a partial transition can be reconciled
   to one ending-cycle basis without consuming obligations twice. Discard
   unpublished next-cycle changes. A mere rebate plan earns no payout.
   Reverse any provisional rebate benefit before tallying. Preserve already
   earned liabilities.
5. Publish a single verified closure snapshot under [ADR 0001](0001-fair-closure-algorithm.md).
   Require balanced reserves, complete claim weights and elapsed notice
   before refunds. Retry individual transfers independently. A frozen vault
   or damaged ledger may delay distribution but cannot veto the decision
   to close.

This overrides ADR 0010's requirement to finish a due boundary before
standalone voted closure. Automatic closure retains its ordinary checks.
It also changes [automation failure handling](0010-governance.md), mandatory
rebate transfer at publication and fixed next-cycle re-proposal timing.
Existing votes must not acquire new discretionary blocking powers. Migration
must preserve passed closures and reconstruct their vote evidence and
committed accounting before enabling the new paths.

## Threat Model and Attack Mitigations

A cranker can withhold work until a deadline. Publish pending work and
deadlines on chain so another cranker can act. Timeouts record non-execution
only. Neither bogus accounts nor retries shorten a window. Bind receipts to
pool, proposal and attempt, and serialize payment, timeout and closure against
the same state. Reject stale cursors after the seal. Bound dependency fan-in
and store compact final receipts so checking one item never requires replaying
its ancestry.

## Invariants and Properties

Verify on localnet with interrupted batches and competing crankers.

- A provider that always reverts cannot stop an unrelated configuration,
  payment or next cycle. Only an approved blocker holds completion, and
  expiry releases it without a provider transaction.
- Test rejected, pending and successful antecedents, cross-pool references,
  cycles, deadline edges and both deferral choices. No dependent executes early.
- Fail three successive approved attempts. Check each configured delay,
  one successor per failure, fresh votes, no double payment and no retry
  after rejection or closure.
- Actuate a passed close before scanning and after every batch type, including
  partial payment, partial funding, rebate reservation and a stuck blocker.
  Test an unfinalized winning vote, a losing vote and an expired cycle clock.
  Race closure with payment and verify one ledger result and one refund basis.
- Exercise frozen transfers, missing accounts, zero obligation and maximal
  batches. Assert closure can latch even when claims cannot yet be paid.

## Consequences

Independent execution adds accounts, rent, monitoring and reconciliation
work. Deadlines bound waiting but cannot guarantee execution without a
willing fee payer and a live chain. Voters gain control over dependencies
and repeated votes without granting an external program indefinite control
over pool closure.

## Implementation References

Current behavior to change in [proposal and cycle guards](../src/pool.rs),
[inventory and payments](../src/rollover.rs), [ordered settlement](../src/settlement.rs),
[governance](../src/governance.rs) and [provider dispatch](../src/automation.rs).
