# ADR 0011: Rollover liveness and conditional proposals

## Status

Proposed on 2026-12-29. The implementation on `next-release` supersedes
the [ADR 0010](0010-pool-rebate-eligibility.md) rollover and
[governance rules](0010-governance.md) for fresh pools. See the
[verification record](0011-verification.md) for the tested scope.
This status does not authorize deployment or promotion to main.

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

See the [proposed timing and account specification](0011-bounds.md) for task 11.01.

### One cycle transition across multiple transactions

The first rollover transaction takes an exclusive pool lock **before any
boundary effects**. Every subsequent batch belongs to that same transition.

```text
Rollover due or active when closure wins
    → finish the frozen boundary → publish N+1 directly into Closing
    → cannot finish by recovery deadline → Closing at checkpoint N
No rollover due or active when closure wins → Closing immediately
```

Quorum lock restricts governance. Rollover lock protects a transition and
also applies when the ending pool was already quorum locked. Keep the ending
quorum decision, cutoff and rules frozen. A second caller resumes the same
work. No timeout, failed transaction or change of cranker reopens the pool.

| While `RollingOver(N)` | Rule |
| --- | --- |
| Read pool state | Report N, the rollover phase and progress. Expose staged values separately. |
| Deposit, join, leave, pause, spend, vote on ordinary proposals, execute standalone actions or start another rollover | Reject at every entry point, including automation calls. |
| Resume a batch or resolve an expired operation | Allow only work bound to this pool, ending cycle, phase and expected cursor or outstanding item. Reject stale and duplicate effects. |
| Open, vote on or finalize closure | Always available under the independent ballot rules below. Approval queues closure immediately after this rollover. |

Keep `current_cycle`, the cycle start, active configuration, roster and
funding counts at N. Stage N+1 changes in versioned records. A reader must
never combine partially processed members with the next cycle's rules.
Transfers and provider calls that commit during settlement are real effects
of N. Persist their receipts and update the ending ledger exactly once.
The lock gives a single cycle publication point. It cannot roll back a
transfer committed by an earlier transaction.

**Only the final transaction publishes N+1.** Verify from program-owned
progress that every required batch completed, every due item has a recorded
disposition, reservations balance and required accounting and rebate work
is complete. A permitted failure or deferral closes that item's work for N.
A reverted transaction leaves it outstanding. Atomically select the completed
state version, advance the cycle by one, set its start and quorum status,
record completion and either release the lock or transfer it directly to
closure if voted or automatically triggered. Never expose an open N+1
between owners. If publication reverts, N remains locked. Never infer
completion from elapsed time.

### Atomic failure and retry

A failed transaction reverts all its program effects together, including
transfers, provider writes, member changes, reservations, receipts, reward
counts, lock changes and cursor movement. The last successful transaction
defines the checkpoint. If acquisition itself reverted, no new lock exists.
Once acquired, the lock survives a later failed batch. A verified business
outcome such as a budget shortfall is recorded by a successful transaction.
A revert alone cannot mark a proposal failed or schedule another vote.

At acquisition, before each batch or retry, and before publication, check
the canonical closure decision under the writable pool lock. A winning vote
reserves the next lock acquisition for closure after the boundary owed at
the vote deadline. It does not interrupt that boundary. Block ordinary
operations and any further rollover. After an error or uncertain confirmation,
reload the checkpoint. Resume remaining work if the attempt window is open,
or use the recovery handoff below if it has expired. Enforce the same check
on chain for stale clients. No single revert authorizes skipping work.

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

#### Withdrawal payment intent

A YES vote on `ApproveWithdrawal` authorizes the immutable request amount
to its exact SPL token account address for the pool vault's USDC mint.
The account can belong to a third party. The authority at payment can
differ from the authority at voting or acceptance, even after account
closure and recreation. The liability's `beneficiary` records the requester
for benefit accounting. It grants no right to choose another destination.
This decision preserves vendor payments and all existing liabilities.
They carry no snapshot of a wallet owner, so requiring one retroactively
could strand accepted payments.

Show the amount, full destination, mint and authority risk before approval.
Voters who require a particular controller should decline if they cannot
accept a change in control. During the budget scan, check the request and
recipient address, exclude the vault and require an initialized SPL account
with the vault mint. Treat an absent or frozen account as unavailable and
a wrong mint as invalid. The budget decision activates the recorded terms.

Every settlement, including a retry after pool closure, checks the stored
request, amount, destination and mint. A closed, frozen or wrong-mint
account leaves the full unpaid reserve intact. Only the same address with
the original mint can receive payment, once. Permanent loss of that
destination can therefore leave funds reserved indefinitely.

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
| Voted closure | Outside proposal groups. First in line for the pool lock. |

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
   winners by transaction order. Discretionary draws resume only when
   the pool reopens, subject to the active limits and spending checks.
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
4. **Acceptance makes each withdrawal an irrevocable pool liability.**
   Stage the complete list of distinct requests, their fixed amounts and
   destinations, the full reserve and the ending-cycle benefit charges.
   One acceptance record activates them together before the first transfer.
   Future configuration and limits still require cycle publication. They
   create no payment entitlement.

Settle each liability once, during rollover or later through the same
permissionless payment instruction. A successful transfer atomically marks
the request paid and reduces the outstanding reserve. A reverted transfer
changes neither. If its window ends, record the item as outstanding and
continue rollover. The claim remains payable through closure, even if its
destination is temporarily unusable. No retry may redirect it, create a new
vote or charge its benefit a second time. Exclude the outstanding reserve
from spendable funds, rebates and member refunds exactly once. In every
checkpoint, accepted amount equals paid amount plus outstanding amount.
This supersedes ADR 0010's fresh vote and rollover-only transfer rules for
accepted liabilities. Pre-acceptance failures retain the retry policy.

For example, with 100 USDC available, approved payments of 60 and 50 and
a new spending limit all fail the same budget check. An unrelated admission
can proceed. With 110 available the budget fits, even if the new limit is
200, because that limit creates no payment or guaranteed balance.

### What happens at the boundary

First apply the existing vote, lock, execution-cycle and timelock rules.
Waiting for initial eligibility is not an execution failure. Freeze the
eligible work set and its deadlines. Advancing the scan cursor records
the disposition of each item independently of executing its effect.
The table governs uncommitted actions. Accepted withdrawals remain due
until paid, even if the transfer fails or the execution window expires.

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
whole due set. Release only provisional holds on pre-acceptance failure
or deferral. Accepted withdrawals follow the liability rules above.
Count only committed eligible work.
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

For a retryable terminal failure before commitment in cycle N with delay D, store a unique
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

### Independent closure vote, shared settlement lock

Only one operation may own the pool transition lock. A closure ballot runs
on its own clock. Opening, voting and recording the result never require
the lock, cycle advancement, a quorum unlock or a proposal inventory scan.
Use a separate ballot sequence so a vote cannot change the frozen ordinary
proposal count. Closure settlement waits until closure owns the lock.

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
3. **Decide and request the lock.** Anyone can finalize at the deadline.
   A win creates one irreversible closure request. A loss changes nothing.
   Treat a winning expired ballot as pending even before explicit finalization.
   Check it on every mutation, including rollover start and completion. No
   ordinary write, new ballot or subsequent boundary may overtake the request.
   Route existing approved closures through the same request, preserving
   legacy vote rules and a finite chain-time fallback for unfinished ballots.

   **Finish the rollover attempt first.** Determine the single boundary
   owed when the ballot wins using its deadline and committed pool state.
   Record that choice once. Late finalization cannot add more boundaries.

   | State when closure wins | Required action |
   | --- | --- |
   | No rollover active or due | Acquire the lock and seal the committed pool immediately. |
   | Boundary due but unstarted | Start that boundary under the lock with closure queued. |
   | Rollover in progress | Resume its checkpoint. Keep the lock through the full attempt. |
   | Closure already owns the lock | Resume the same settlement. Duplicate requests have no effect. |

   A full attempt processes the entire frozen inventory through all phases,
   including independent work after a failure, settlement, member processing
   and final publication. Every due item must have a committed result, a
   permitted deferral, an outstanding liability or a protocol-defined failure.
   Honor existing execution windows and blocker deadlines. A vote, a failed
   transfer or a caller claiming to have tried cannot end the attempt early.
   On success publish N+1 and seal in one transaction.

   **Recovery if completion is impossible.** A reverted transaction leaves
   no on-chain proof of an attempt. To prevent a permanent lock, fix a finite
   recovery deadline from the winning vote deadline and the protocol's
   maximum time for a full boundary, including all execution and blocker
   windows. Freeze this schedule even if indexing or acquisition fails.
   Retries and late finalization cannot reset it. Expiry proves only that
   the opportunity to finish elapsed. It cannot prove every call ran.

   At expiry, if still incomplete, stop further batches. Anyone may submit
   a standalone transaction using the pool and canonical ballot evidence to
   invalidate the transition ID and unpublished state, preserve the committed
   ledger and seal at N. It requires no failing work accounts or provider
   calls. Check ownership and transition ID on every write. Never unlock
   for ordinary use. Without a winning vote this fallback is unavailable.

   Notice delays distribution only.
   Freeze a bounded notice in seconds at ballot creation, measured from
   approval. For legacy approvals honor the later of the original timelock
   and the remaining cycle delay converted at the frozen cycle duration,
   crediting time already served. No cycle advance is required.

   If an automatic trigger coincides with a ballot, decide at publication.
   An automatic seal before the winning deadline carries no ballot notice.
   At or after that deadline the queued win governs, even if the automatic
   trigger was staged earlier. A later vote or finalization can record the
   ballot result but cannot change the sealed notice for either member
   refunds or eviction escrow.
4. Reconcile in permissionless batches from committed receipts and saved
   member state. Use a closure cursor over the committed roster and liability
   journal. Invalidate uncommitted spending authority and suppress successor
   votes. Mark only unaccepted approvals `PoolClosed` and release provisional
   holds once. Preserve accepted withdrawal liabilities, paid receipts,
   ending benefits, escrow and surplus. The liability journal must be
   sufficient even if a proposal page is missing. On normal handoff use the
   published ledger. On recovery discard only staged N+1 changes, including
   provisional obligation deductions. A payment racing the seal must update
   cash and the matching liability together so the residual balance is unchanged.
   A mere rebate plan earns no payout.
   Reverse any provisional rebate benefit before tallying. Preserve already
   earned liabilities.
5. Publish a single verified closure snapshot under [ADR 0001](0001-fair-closure-algorithm.md).
   Require balanced reserves, complete claim weights and elapsed notice
   before refunds. Retry individual transfers independently. A frozen vault
   or damaged ledger may delay distribution but cannot veto the decision
   to close.

This replaces cycle-based closure voting and adds a bounded recovery
exception to ADR 0010's completion requirement. Existing automatic closure
triggers retain their behavior. **Deferred decision:** empty or unreachable
electorates and other degenerate cases belong to a future auto-closure
specification. This ADR grants no new authority to close without a vote.

Budget grouping replaces standalone budget execution and last-write-wins
configuration and allowance updates.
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

- Interrupt after each successful batch and fail the final transaction.
  Assert the pool still reports `RollingOver(N)`, ordinary writes fail and
  no N+1 member or configuration is active. Resume with another cranker.
  Verify one publication, no repeated transfers and rejection of stale batches.
- Force a revert after a transfer and before cursor advancement. Compare the
  ledger, recipient balance, receipts, rewards and progress to the preceding
  checkpoint. Retry without approval and verify exactly one payment.
- Approve closure during a failing batch. Verify the retry continues the
  boundary, unrelated work completes and publication transfers the lock
  directly to closure. Repeat with a due but unstarted boundary. Verify that
  no second boundary can start.
- Force a mandatory phase to remain incomplete. Reject early recovery.
  At expiry race handoff with a stale retry. Verify one seal, no partial
  publication and no diversion on a losing vote.
- Interrupt before acceptance and after every transfer in an accepted
  budget. Verify that every accepted recipient is paid or fully reserved
  exactly once, and closure refunds are invariant under payment order.
  Retry a frozen destination after closure without a new vote.
- A provider that always reverts cannot stop an unrelated configuration,
  payment or next cycle. Only an approved blocker holds completion, and
  expiry releases it without a provider transaction.
- Test independent and conflicting edits, mixed configuration payloads,
  omitted budget entries, duplicate requests, shortfalls and both deferral
  choices. Interrupt staging and prove that no partial budget becomes live.
- Stop rollover before opening a ballot and leave it stopped through voting,
  finalization and recovery expiry, then tally and claim. Repeat while
  locked, with no funded members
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

See [proposal and cycle guards](../src/pool.rs),
[inventory and payments](../src/rollover.rs), [ordered settlement](../src/settlement.rs),
[governance](../src/governance.rs) and [provider dispatch](../src/automation.rs).
