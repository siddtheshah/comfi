# ADR 0014 — Count proposal votes one funded cycle at a time

**Proposed · 2027-01-02 · Ordinary governance and shared vote counting**

## Context and problem statement

A member who first votes in C2 of a three-cycle proposal should contribute
at most two voting units (VTC). A member who changes sides in C2 should
keep their C1 vote on the original side. The program at `329f860` cannot
represent either rule reliably.

### Current behavior and its rationale

- [Pool quorum](../src/pool.rs#L919) checks funded headcount and the
  funded share of registered members for pool health. It does not measure
  proposal turnout.
- [Voting](../src/pool.rs#L283) creates one receipt per proposal and voter.
  The [weight](../src/pool.rs#L1359) is credited immediately. Take the
  greater of the funded streak and one plus the number of whole obligations
  covered by surplus, capped at the full proposal duration. A zero obligation
  gives full duration. A first vote in C3 can therefore earn all three VTC.
  A second transaction cannot revise the choice.
- [Passage](../src/pool.rs#L1578) requires more yes than no and enough yes
  votes to meet the effective threshold, rounded up, against the deadline
  electorate times the full duration. An empty ordinary electorate fails.
  With five eligible members at the deadline and a 60% threshold over three
  cycles, the requirement is nine **yes** VTC, regardless of turnout.

[ADR 0004](0004-sybil-resistance-and-governance-takeover-defense.md)
uses mature voters and approval floors to limit takeovers.
[COMFI-AUD-01](https://github.com/siddtheshah/comfi/blob/a3764402ed93712f71f644dd4c2c67daf0766a89/ISSUES.md#comfi-aud-01--ending-cycle-approvals-use-the-next-cycles-voting-denominator)
showed why the voting boundary matters. One yes among three eligible voters
could pass when rollover left only one eligible voter in the next cycle.
[Duration scaling](https://github.com/siddtheshah/comfi/commit/a3764402ed93712f71f644dd4c2c67daf0766a89)
attempted to account for funded participation. Its
[original test](https://github.com/siddtheshah/comfi/blob/a3764402ed93712f71f644dd4c2c67daf0766a89/programs/comfi/src/pool.rs#L10017-L10033)
describes three members funded twice and two funded once, giving eight
opportunities. It sets the electorate to the average of four. Multiplying
by two works for that fixture, but a deadline count of three or five would
give six or ten for the same funding history. A
[later fix](https://github.com/siddtheshah/comfi/commit/7e9e7058075ae85cff02613e8768180ab8be6bad)
preserved the ending electorate for rollover and delayed finalization.
That addresses the boundary error. The audit did not require retroactive
credit, immutable choices or extrapolating one electorate across all cycles.

## Decision drivers and options

Keep the protection against later membership changes. A single opening or
deadline snapshot misses changes within the window. Requiring a fresh vote
every cycle would make continued participation depend on repeated signing.
Instead, carry choices forward and settle each cycle separately.

## Decision outcome

One VTC is one eligible funded member's voting opportunity in one cycle.
For each cycle from opening through deadline inclusive, use the ending
cycle's committed records before applying successor membership or funding.

1. Count each active, funded member eligible for this action once in
   available VTC. Apply [maturation](../src/pool.rs#L1330) and exclude
   the target of an eviction from both capacity and voting.
2. Count the member's last valid choice before the cycle closes once as
   AGREE or DISAGREE. Silence before the first vote contributes capacity
   only. A choice stands until changed. Changes within a cycle replace
   the pending choice. Closed cycles are immutable.
3. A funding lapse preserves the standing choice. It resumes automatically
   without a new signature when the member is funded and eligible again.
   Ineligible cycles add neither capacity nor votes. Prepayment earns no
   advance credit. Joining or regaining eligibility cannot fill past gaps.
4. Accumulate the counts and threshold requirements together. Evaluate
   passage only after the final cycle is recorded.

For cycle i let F be eligible funded members, Y agree, N disagree and
C = Y + N. Let q be proposal turnout and p effective approval in basis
points (10,000 = 100%). Each sum runs over the voting window.

```text
quorum met     when 10,000 × Σ C >= Σ (q × F)
approval met   when 10,000 × Σ Y >= Σ (p × C)
```

Both tests must pass. Zero total capacity or zero votes cast fails.
Use checked, widened integer arithmetic. Never round per cycle. With fixed
rates these are exactly turnout over available VTC and agreement over cast
VTC. Preserve action-specific approval floors and the existing strict
yes majority as additional safeguards pending the policy decisions below.

### Early rejection (V5)

After a complete ordinary proposal tally at an unlocked rollover, let
R = (deadline cycle − ending cycle) × pool member cap. Before the deadline,
test the same passage rules with R added to available, cast and YES votes.
Keep NO unchanged. Reject immediately if this projection fails. Otherwise
leave the proposal open, even in threshold-met mode. Never write projected
votes to the tally. Locked pools defer resolution as before. Closure ballots
retain their separate rules.

This is a conservative upper bound. Turning a future abstention or NO into
YES cannot hurt any test. Adding another eligible YES increases both
numerators and denominators equally, so neither ratio can decrease.
The fixed cap covers new members and restored eligibility. Using today's
funded count could reject a winning proposal. Some pools may never fill
all seats, so rejection may come later than the first practical obstacle.

For example, with one seat and four cycles, two silent cycles leave at
most 2/4 turnout, below 60%. Two NO votes leave at most 2/4 approval.
One NO can still recover to 3/4 YES and pass a 66.67% floor.

### Worked examples

With five eligible members throughout, 60% turnout requires nine of 15 VTC.
If all five first agree in C3, approval is 100% but turnout is only 5/15.
A first AGREE in C2 counts twice if still eligible in C3. AGREE in C1
followed by DISAGREE in C2 and no further change yields one agree and two
disagree VTC.

If a member agrees in C1, loses funding in C2 and is funded and eligible
again in C3, their contribution is two available VTC and two agree VTC
without signing again. C2 contributes zero to both totals.

With changing membership, 60% turnout and 66.67% approval give the following
result. The last two columns show exact requirements before rounding.

| Cycle | Available | Agree | Disagree | Cast | Required cast | Required agree |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C1 | 5 | 2 | 0 | 2 | 3 | 1.3334 |
| C2 | 4 | 3 | 1 | 4 | 2.4 | 2.6668 |
| C3 | 6 | 3 | 1 | 4 | 3.6 | 2.6668 |
| Total | 15 | 8 | 2 | 10 | 9 | 6.667 |

Turnout is 10/15 and approval is 8/10. Both pass. Using the final six
members for all three cycles would incorrectly require 11 of 18 VTC.

## Invariants, risks and consequences

For every cycle, 0 ≤ Y + N ≤ F. Bind choices to authenticated membership
and proposal identity. Freeze inputs at the cutoff even if rollover runs
late. Process each proposal-cycle exactly once across retries and bounded
batches. [Rollover](../src/rollover.rs) and
[manual finalization](../src/pool.rs#L2765) must use identical committed
totals. Missing cycles must block finalization. Never infer them from live
counts. This requires additional state and bounded work during rollover.

Approval among participants lets fewer members authorize an action. At
60% turnout and 66.67% approval, seven yes and two no can pass with 15
available VTC. The current 66.67% rule requires eleven yes for five deadline
voters over three cycles. Review turnout settings alongside approval floors.

Pool locking stays separate under [ADR 0002](0002-low-quorum-pool-locking.md).
[ADR 0013 closure objections](0013-closure-objections.md) share standing
choices and per-cycle counting. Closure uses its own timed intervals and
eligibility rules. A 10% veto against cumulative available VTC replaces
the ordinary quorum and approval tests. Silence permits closure.

## Fresh deployment implementation (V4)

The provisional policy uses 6,000 bps turnout with no separate absolute
minimum. Each proposal stores this rate and its approval rate at creation.
A strict YES majority and the action floors still apply. Changes to policy
need governance review before deployment.

The keeper calls `tally_proposal_cycle` before resolving each active
proposal. Each transaction follows at most eight published member links
and supplies the matching receipt PDA even for abstentions. A missing
cycle or incomplete cursor prevents resolution. This costs up to
ceil(members / 8) additional transactions per voting proposal per cycle
(one for an empty roster). The pool creation cap is floor((2³² − 1) / 366)
to keep existing YES and NO fields representable.

Run `npm run test:voting` for the Rust suite (including exhaustive small-pool
continuations), fresh testing builds and an isolated validator. The scenario
checks early turnout and approval rejection, frozen tallies, refusal of a
late revision, recovery through standing votes and closure finalization.
With fresh binaries, rerun just `bash scripts/adr11-localnet.sh funding vtc`.

## Policy questions for deployment

- Specify where proposal turnout is configured, whether an absolute member
  minimum also applies, and whether rates freeze at opening or follow each
  cycle's effective configuration. Never reprice closed cycles.
- Confirm whether a configured approval rate at or below 50% may override
  the existing strict majority.
