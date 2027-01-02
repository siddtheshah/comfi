# ADR 0013 — Closure nominations and cycle-weighted objections

**On-chain rules for fresh deployments, 2027-01-02.** This replaces the opening,
voting and timing rules in [ADR 0011](0011-rollover-liveness.md#independent-closure-vote-shared-settlement-lock)
and its [bounds](0011-bounds.md). The shared settlement lock remains in force.
C2 implements the ballot in [ballot.rs](../src/ballot.rs).
Settlement verification and client updates remain in C3 and C4. Regenerate
the IDL and update clients before deployment.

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

Pin the committed roster version at nomination. Active funded members
may vote regardless of maturation. When nobody is funded, use active
contributors with positive remaining contributions. Freeze W as the number
of eligible people multiplied by N, the maximum number of person-cycle
votes. Later changes to funding, membership or cycle length cannot change
this denominator or who can vote.

Use the ordinary [proposal calculation](../src/pool.rs) at the time of voting.
Each wallet signs once. Its receipt records the accumulated cycle weight

`min(N, max(funded_cycle_streak, 1 + floor(surplus_amount / member_obligation_amount)))`.

Read the published member and pool terms when the vote is cast. In a
three-cycle ballot a two-cycle streak gives two units even without surplus.
One prepaid cycle alongside that streak still gives two. Two prepaid cycles
give three. Streak and prepayment overlap, so adding them would double
count cycles. A longer streak is capped at three. Funding changes before
voting may affect weight, while a recorded receipt is final. There is no
second signature per cycle or automatic increase after casting.

Preserve pinned and ending eligibility independently through rollover.
Reject duplicate receipts, unauthorized wallets, wrong versions and late
votes. The NO tally records weighted objections. YES is optional support
and cannot override objections. Opening alone creates no voting receipt.

## Decision and liveness

Ten percent can block. Require `max(1, ceil(W / 10))` units. W of 1–10
requires one, 11–20 requires two. At W = 0 no one can meet the minimum.
Silence always permits closure. A sole eligible member can block alone.
At expiry anyone can finalize. Below threshold queue closure exactly once.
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
