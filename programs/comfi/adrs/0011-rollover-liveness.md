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
- Members must be able to open and finish a closure vote even if the cycle never advances.
- Preserve committed transfers, protected capital and fair closure accounting.

## Considered Options

A single ordered queue gives every provider a veto. Letting a cranker skip
any failed transaction gives the cranker a veto instead. Counting failed
transactions cannot establish failure because a reverted transaction leaves
no durable counter. Use explicit execution terms, independent work records
and a separate voting and settlement process for closure.

## Decision Outcome

### What voters approve

Bind the following fields to the immutable proposal before voting. Resolve
pool defaults at creation and display the effective terms in every client.
Standalone execution must enforce the same conditions and consume the same
approval. No caller may change policy after a vote.

| Field | Meaning | Default |
| --- | --- | --- |
| Merge group | Derived from the action and the state it changes | Assigned by the program |
| `blocking` | Whether unresolved execution can hold normal cycle completion | False |
| `defer_until` | Last eligible cycle for the same approval, or absent for a non-deferrable action | Absent |
| `repropose_after` | Positive number of cycles after terminal failure before a fresh vote may open, or `Never` | One for withdrawals, `Never` otherwise |

All numeric windows have finite protocol bounds. Reject unsupported
combinations before voting. Only action types expressly allowed by the
program may block, and voters must approve that flag at the pool's critical
configuration threshold or higher. Initially allow only nonfinancial configuration changes
to block. A blocking action has a finite on-chain deadline and cannot defer
to a future cycle while holding the current one open. Closure has fixed
rules below and cannot be made conditional, deferrable or subject to a veto.

### Which changes must merge together?

The program derives the group. Voters see the affected state and base
version. There is no user-defined dependency graph or condition language.
The only prerequisites are the action's own checks and, for a grouped
change, acceptance of the complete group.

| Change | Merge rule |
| --- | --- |
| Admission, eviction, automation lifecycle or nonfinancial configuration | Apply independently when targets are disjoint. Recheck the expected target version and ordinary eligibility at commit. |
| Competing edits to the same member, installation or configuration field | In ascending proposal ID order, the first valid edit advances the version. A conflicting edit fails as stale. Unrelated edits continue. |
| One-time withdrawals, member and automation spending limits, contribution obligations and rebate terms | Merge all approved changes due at the same pool boundary as one budget. |
| Voted closure | Always outside every group and queue. |

Apply only the fields that changed from the approved base. A full configuration
payload cannot overwrite unrelated edits. A proposal touching any budget
field goes into the budget in its entirety. Validate its other fields there too.
Process independent edits before budget validation in a staged view, preserving
the ending electorate and withdrawal authorization. For example, two edits to
different installations can succeed independently. A new limit for an
installation being revoked must fail validation against the staged state.

#### One budget decision per pool and boundary

1. Keep individual votes and thresholds. Freeze the complete set of approved,
   due budget edits at cutoff, including eligible deferrals. Exclude rejected
   and still timelocked items. Deduplicate identical payment requests.
   No caller can split the set, execute a budget edit standalone or choose
   winners by transaction order. Existing discretionary draws against already
   active limits retain their ordinary spending checks.
2. Stage the changes in bounded batches against the same snapshot. Validate
   every target, reject incompatible writes within the budget, and check all
   due payments together against ADR 0010 spendable funds. Keep time periods
   separate. A future contribution cannot fund a current payment. A cap
   authorizes future spending and reserves no cash. Rebate policy changes
   apply next cycle. The current optional rebate remains subordinate to
   payments.
3. Publish one acceptance record only after proving completeness and validity.
   No staged entry has effect without that record. A conflict, unmet
   prerequisite or shortfall prevents **every** change in that budget from
   taking effect. Keep prior rules, release provisional holds and continue
   unrelated work. A shortfall fails the group. For temporary unavailability
   defer the whole group only if every item allows another cycle. Otherwise
   fail the group. Budget proposals cannot block rollover. A fresh vote
   re-enters the budget for its next eligible boundary.
4. Acceptance commits the plan together. Pay from the reserved total in
   resumable batches and activate future terms at their approved boundary.
   An individual transfer that fails after acceptance follows ADR 0010's
   payment failure rules. It cannot undo a settled transfer or reopen the
   merge. Closure can still cancel outstanding work.

For example, with 100 USDC available, approved payments of 60 and 50 and
a new spending limit all fail the same budget check. An unrelated admission
can proceed. With 110 available the budget fits, even if the new limit is
200, because that limit creates no payment or guaranteed balance.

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
use the first available full voting window. Preserve the action, base versions
and retry policy, link the predecessor, issue a new ID and zero votes, and
apply current voting rules and fresh execution delays. Express deferral
duration relative to the new eligibility window. Never extend an expired
provider authorization. A revised authorization requires a new submission.

Repeat the schedule after each approved attempt fails. No automatic successor
for a rejection, stale authority, obsolete base version, pending deferral,
ambiguous transaction or closing pool. Scheduling and retries earn no
execution rebate. Failure to fund successor rent cannot stall rollover.

For example, an invocation eligible in cycle 8 can defer through 9 if the
provider is unavailable. If it fails in 9, a delay of three opens a fresh
vote no earlier than cycle 12. Revocation invalidates the old authorization.

### Voted closure runs on its own clock

Opening, voting, deciding, sealing, tallying and claiming must work with
normal cycle processing stopped. No step requires proof of a stall, a
current cycle, quorum unlock, a proposal inventory scan, a provider call or
a successful rollover. Use a separate pool-scoped ballot sequence so a
closure vote cannot change the frozen ordinary proposal count.

1. **Open.** Any eligible member can open a closure ballot immediately,
   including during partial funding or a lock. Maintain a versioned snapshot
   of the last fully committed membership, funding and closure rules from
   pool creation onward. Publish changes atomically with the corresponding
   roster commit. Until then use the previous version, including historical
   voter records for members already processed. Pin that version for the
   ballot. No scan of a partially rewritten roster is required.
2. **Vote.** Funded members may vote regardless of maturation. When nobody
   is funded, use active contributors with positive lifetime contributions.
   Use the same eligible set for proposing, voting and the denominator.
   Each eligible member has one vote per ballot, with one receipt. Freeze
   the pool threshold with a 5,001 bps floor and round required yes votes
   up. A new ballot uses a bounded duration in seconds from the chain clock.
   Voting opens at creation and ends at the exclusive deadline. Cycle
   changes cannot alter eligibility, weights or deadlines. Opening a ballot
   alone freezes no funds. Allow one live ballot per pool. Anyone can
   finalize an expired ballot and a loss permits a fresh one immediately.
3. **Decide and seal.** At the deadline anyone can finalize. If the
   threshold is met, seal the pool irreversibly in the same transaction.
   Every ordinary mutation must check for a winning expired ballot before
   writing, so delaying finalization cannot buy extra spending time. A loss
   leaves ordinary operations available. Honor existing approved closures
   immediately through `actuate_voted_close`, even during another ballot.
   Preserve the original electorate, weights, thresholds and voting mode
   for outstanding legacy votes with a finite chain-time fallback deadline.
   All successful paths converge on one seal and one accounting checkpoint.
   Reject subsequent ordinary writes, including retries and stale batches.
   No token transfer is required to seal. Notice delays distribution only.
   Freeze a bounded notice in seconds at ballot creation, measured from
   approval. For legacy approvals honor the later of the original timelock
   and the remaining cycle delay converted at the frozen cycle duration,
   crediting time already served. No cycle advance is required.
4. Reconcile in permissionless batches from committed receipts and saved
   member state. Use a closure cursor over the committed roster and liability
   journal. The seal invalidates all outstanding authorizations at once,
   so a missing proposal page cannot hold up refunds. Keep paid withdrawals
   final. Cancel uncommitted effects,
   mark unpaid approvals `PoolClosed`, release their holds once and suppress
   successors. Preserve escrow, surplus and committed benefits. Journal
   member changes before each batch so a partial transition can be reconciled
   to one ending-cycle basis without consuming obligations twice. Discard
   next-cycle changes that have not activated. A mere rebate plan earns no payout.
   Reverse any provisional rebate benefit before tallying. Preserve already
   earned liabilities.
5. Publish a single verified closure snapshot under [ADR 0001](0001-fair-closure-algorithm.md).
   Require balanced reserves, complete claim weights and elapsed notice
   before refunds. Retry individual transfers independently. A frozen vault
   or damaged ledger may delay distribution but cannot veto the decision
   to close.

This replaces cycle-based closure voting and ADR 0010's requirement to
finish a due boundary before voted closure. Automatic closure retains its
ordinary triggers and uses the same seal. Budget grouping replaces standalone
budget execution and last-write-wins configuration and allowance updates.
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
the same state. Reject stale cursors after the seal. Derive budget membership
from canonical inventory and verify the complete set before publication.
Keep the ballot tally and pinned voter records independent of that inventory.

## Invariants and Properties

Verify on localnet with interrupted batches and competing crankers.

- A provider that always reverts cannot stop an unrelated configuration,
  payment or next cycle. Only an approved blocker holds completion, and
  expiry releases it without a provider transaction.
- Test independent and conflicting edits, mixed configuration payloads,
  omitted budget entries, duplicate requests, shortfalls and both deferral
  choices. Interrupt staging and prove that no partial budget becomes live.
- Stop rollover before opening a ballot and leave it stopped through voting,
  finalization, tally and claims. Repeat while locked, with no funded members
  and midway through roster changes. Test duplicate votes, pinned eligibility,
  rejected ballots, deadline races and spending before a winning vote is sealed.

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
willing fee payer and a live chain. A budget conflict can delay otherwise valid
financial changes. Members retain control over closure and repeated votes
without granting an external program indefinite control over pool closure.

## Implementation References

Current behavior to change in [proposal and cycle guards](../src/pool.rs),
[inventory and payments](../src/rollover.rs), [ordered settlement](../src/settlement.rs),
[governance](../src/governance.rs) and [provider dispatch](../src/automation.rs).
