# ADR 0013 — Closure nominations and cycle-weighted objections

**Proposed amendment for fresh deployments · 2027-01-02.** This replaces the opening,
voting and timing rules in [ADR 0011](0011-rollover-liveness.md#independent-closure-vote-shared-settlement-lock)
and its [bounds](0011-bounds.md). The shared settlement lock remains in force.
V4 replaces C2’s frozen roster in [ballot.rs](../src/ballot.rs). The pool
settles elapsed intervals before any choice, eligibility or publication
change. Separate provisional counts become live only at publication.
The ballot account mirrors settled totals on vote and finalization.
During voting, use the pool tally and its interval clock for current totals.
The first signature uses `vote_closure`. Changes use `revise_closure`
with the current receipt revision. Pool, proposal, progress and member
layouts require a fresh deployment and a regenerated IDL. C3 and C4
track broader settlement and client verification.

## Who can nominate

One signature opens a ballot. Verify program ownership, pool, canonical
member PDA and the signing wallet's authority over that record. Use the last
published pool and matching member image even during a partial rollover.
Reject missing, mismatched or inconsistent evidence. Never read a staged
successor, a wallet balance or a caller's estimate.

On a copy, run the same benefit settlement as
[`Member::settle_closure_benefit`](../src/pool.rs), including pending index
accrual for funded intervals and its fixed-point rounding. In atomic USDC let

- S be outstanding ordinary surplus and E be unpaid eviction surplus escrow.
- C be remaining total contributions after refunds and transfers to escrow.
- B be cumulative benefits after that synchronization.
- U = E + S + max(0, C − S − B).

Use widened checked arithmetic, require S ≤ C and floor only the junior
claim at zero. A settled closure claim contributes no ordinary principal.
Count escrow only while outstanding. Never subtract a prior payment twice
or charge pool-wide settled capital to an individual. Separate withdrawal
and rebate liabilities confer no nomination right. U measures face value
before any vault shortfall. For C = 100, S = 10 and B = 95, U is 10 with
no escrow. Refunding that 10 leaves C = 90, S = 0 and U = 0. Moving it
to escrow instead leaves U = 10 until collection.

Require U > 0 at opening only. Leaving, exited, evicted, paused, immature
and unfunded holders can nominate. Opening neither spends capital nor casts
an objection. Lock, deficient funding, unreachable quorum and a stalled
rollover never gate nomination, objection or finalization.

## Voting window and weight

Default to **three cycles** so one missed cycle leaves two more to respond.
At creation accept 1–366 whole cycles independently of withdrawal terms.
At opening freeze N = close_deadline_cycles and D = committed
cycle_duration_seconds. Use checked chain time over [open, open + N × D).
A weekly pool therefore defaults to 21 days. Long cycles imply long waits.
Neither rollover progress nor a later schedule edit moves the deadline.
The existing post-decision notice is separate. Creation accepts
`closureTiming: { cycles, notice }` with notice in seconds. The stored
duration in seconds is a derived value for readers.

### Count each closure cycle separately

Apply [ADR 0014](0014-proposal-voting.md) to standing choices, eligibility
checks and VTC accrual. Closure keeps its independent clock, eligibility
exceptions and minority veto. Ordinary turnout and approval tests do not apply.

Split the window into N consecutive intervals of length D starting at
nomination. For each interval use the latest committed pool and matching
member records published strictly before its end. A change at the boundary
belongs to the next interval. Staged rollover data never counts. If rollover
stalls, the last published roster remains in effect at each cutoff. Preserve
the historical inputs or equivalent settled totals so delayed processing,
retries and later publications cannot change or duplicate a closed interval.
Keep processing bounded and independent of rollover progress.

1. Count each active funded member once regardless of maturation. Retain
   the closure recovery exception when nobody is funded. In that interval
   use active contributors with positive remaining contributions instead.
   Use the same eligible set for both capacity and choices.
2. Each eligible member adds one available VTC. Count their last valid
   signed choice before the cutoff as one NO (objection) or one YES
   (support). No choice adds only capacity. Nomination casts no vote.
3. Validate the signer and current published eligibility on each vote or
   revision. Bind the choice to the pool, ballot sequence and member.
   Reject unauthorized, stale, replayed and late submissions. A revision
   replaces the pending choice and cannot rewrite earlier intervals.
4. Carry the choice forward without another signature. While ineligible,
   the member contributes neither capacity nor votes. Their choice resumes
   automatically on regaining eligibility. No streak, surplus or prepayment
   can add extra VTC or credit an earlier interval.

For example, eligible counts of 5, 4 and 6 give W = 15 available VTC.
A member first objecting in C2 who remains eligible in C3 earns two NO
VTC and blocks closure. A first objection in C3 earns only one and cannot
block alone. Changing NO in C1 to YES in C2 yields one NO and two YES
if eligible throughout. If a C1 objector is ineligible only in C2 and
never revises, their NO counts in C1 and C3.

## Decision and liveness

Sum available VTC across all intervals to get W. Sum NO VTC separately.
Block when NO reaches `max(1, ceil(W / 10))`. Round once at expiry.
YES cannot cancel an objection. Abstentions remain in W. W of 1–10
requires one, 11–20 requires two. At W = 0 no one can meet the minimum.
Silence always permits closure. If only one member is eligible
throughout, a standing objection from the first interval blocks closure.
At expiry anyone can finalize once all intervals are accounted for.
Below threshold queue closure exactly once.
At equality or above leave the pool open unless an automatic trigger wins.

Serialize all entry points on one pool ballot sequence. Reject parallel
opens and ordinary or automated bypasses. Persist the last successful
nominator wallet across cycles and ballot disposal. After a block reject A
until another eligible B opens, then allow A after B's ballot is blocked.
Failed attempts never change that identity. Never waive the rule for a
sole claimant.

Zero members triggers automatic closure. Otherwise preserve the existing
consecutive locked-cycle trigger at its configured positive limit, resetting
on quorum recovery. Neither route needs a nominator or can be vetoed.
Automatic closure takes priority. Tallying a prior ballot after the seal
cannot change settlement or restart notice. If no different claimant exists and the trigger is disabled,
quorum recovers or cycles stall before the limit, the pool can remain open
until another qualified claimant appears or an automatic condition is met.
Absence of a second claimant alone cannot override a successful objection.

Treat an expired unblocked ballot as pending on every mutation even before
finalization. Use the deadline to determine the single boundary owed.
Preserve ADR 0011 recovery, notice, reserved liabilities and
[ADR 0001](0001-fair-closure-algorithm.md) refund ordering. Late finalization
cannot add boundaries or change refund priority.
