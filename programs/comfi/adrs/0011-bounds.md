# ADR 0011 implementation specification · Timing and accounts

Limits for fresh [ADR 0011](0011-rollover-liveness.md) pools, task 11.01.
See [verification](0011-verification.md) for program and IDL checks.

## Chain clock and recovery

Use Clock.unix_timestamp in seconds. Freeze B = ending cycle start + duration
as the scheduled boundary. Eligibility uses the frozen cutoff B. A newly
eligible item after B first gets a full window at the next boundary.
Publish the schedule with the cycle, even if acquisition never runs.
Use half-open intervals. The following offsets are cumulative from B.

| Work | Allowance | End offset |
| --- | ---: | ---: |
| Acquire, scan and index | 15 min | 900 |
| Independent attempts, including blockers | 60 min | 4,500 |
| Additional time for approved nonfinancial blockers only | 120 min | 11,700 |
| Budget decision and payment attempts | 30 min | 13,500 |
| Member accounting, rebate and publication | 15 min | 14,400 |

These are shared allowances, with no per-item extension. Start ready work
early and advance immediately when resolved. Give ordinary effects through
B+4500 and blockers through B+11700 (exclusive), even if discovered late.
After cutoff record elapsed dispositions without CPI. Outstanding payments
can always settle after acceptance. A late acceptance past B+13500 can go
straight to outstanding. Scan and accounting targets grant no skip rights.
Without winning closure, mandatory batches remain resumable indefinitely.

Pin ballot duration 3,600–604,800 seconds (default 86,400) and notice
0–2,592,000 seconds (default 86,400) at opening. W = open + duration.
Vote only before W. At or after W check the tally before every mutation,
including replacement ballots. A win fixes refund eligibility no earlier
than W + notice and only after reconciliation. For legacy wins retain the
later absolute timelock or cycle equivalent under ADR 0011, credit elapsed
time once and never truncate to the new notice cap.

At W select the active boundary, else the earliest unpublished B <= W,
else seal immediately. For either owed case R = W + 14,400. Since B <= W,
even an unstarted attempt has its entire scheduled allowance by R.
For example, B = W = 12:00 UTC gives recovery at 16:00, including when
first observed at 15:59. Acquisition and retries never move these clocks.
Before R publish directly into closure if complete. At or after R forbid
further rollover writes and seal the committed checkpoint on demand.
Four hours bounds waiting for recovery eligibility. It cannot bound
transaction inclusion, inventory processing or refund completion.

Use checked u64 increments for cycles, IDs and cursors, checked i64
conversions, multiplication and addition for timestamps and checked u128
intermediates for totals and ceiling division. Reject negative timestamps,
overflow, out-of-range values and narrowing loss before effects. Validate
at creation and activation, including the latest derived deadline, and
preflight both W + notice and R before opening. Keep cycle duration
1–31,622,400 seconds, ordinary voting length 1–366 cycles, optional
deferral and successor offsets 1–366 cycles each. Absence disables an
offset. Reject unsupported legacy conversions during migration.

## Version 1 storage

Use fixed Anchor accounts with an 8-byte discriminator, u8 schema (=1),
u8 bump and pool pubkey. PDA seeds are the ASCII kind below, pool key,
then listed suffixes in order (little-endian u64 or raw pubkey). Verify
program owner, discriminator, schema, seeds, pool and links before writes.
Use packed Borsh fields in listed order, zero unused bytes. Unless marked,
numbers occupy eight bytes, timestamps signed. K denotes a public key,
T a u128 total and F a u8 flag or enum. Allocations include the 42-byte header.

| Kind and suffix | Payload | Bytes allocated |
| --- | --- | ---: |
| control | owner F, phase F, transition, N, B, cutoff, inventory bound, scan cursor, work cursor, member cursor, closure cursor, roster version, staged version, ballot sequence, queued boundary ID, R, operation count, liability tail, liability cursor, config version, staged config version, quorum flags, funded count, contributor count, notice end, rebate rate, cash T, escrow T, surplus T, outstanding T, benefits T, rebate reserve T | 512 |
| roster(version) | version, length, funded, contributors, threshold bps (u16) | 256 |
| voter(version, wallet K) | wallet K, next wallet K, version, ordinal, lifetime contributions, funding, obligation, benefit, withdrawal charge, escrow, surplus, active F, funded F | 256 |
| ballot(sequence) | sequence, roster version, denominator, yes, no, W, notice seconds, threshold bps (u16), result F | 256 |
| vote(sequence, wallet K) | sequence, wallet K, choice F | 128 |
| budget(transition) | transition, N, expected, scanned, distinct, first liability index, end exclusive, config version, requested T, reserved T, paid T, charges T, decision F | 256 |
| entry(transition, proposal) | transition, proposal, ordinal, base version, target K, request K, destination K, mint K, group F | 256 |
| receipt(transition, proposal) | transition, proposal, N, expiry, operation count, successor due, effect target K, disposition F, reason F | 256 |
| liability(index) | index, transition, amount, charge, request K, beneficiary K, destination K, mint K, status F | 256 |

Initialize control and roster with the pool. Reserve sequence and transition
zero for absence. Store the roster head in the corresponding versioned pool
configuration alongside existing rule fields. Keep versions immutable once
published and pin ballot versions through finalization. Traverse by head,
next and ordinal, checking length and terminal null. Build a complete
successor before swapping pointers. Initialize each staged voter’s withdrawal charge to zero, including for
departing members. Accumulate only ending withdrawal charges there.
On recovery apply this field once to the committed benefit only if the
budget was accepted. Discard staged benefit and provisional rebate changes.
Preserve existing proposal payloads,
request accounts, inventory pages and configuration data separately.
Use a request's canonical account to bind its unique liability index.
Append contiguous liability ranges per budget. Activate the range and
aggregate charges with one accepted decision. Ignore rejected or abandoned
ranges and preserve accepted ranges across recovery. Keep a dedicated
rebate liability at publication with the transition's unique rebate request
and completing cranker, independent of budget acceptance. Never reclaim
evidence still needed for settlement, closure or a pinned ballot.

## Canonical instruction inputs

Every mutation takes the signer, writable pool and control plus current
ballot when sequence is nonzero (retain latest result). Read Clock via
sysvar. Require expected transition, owner, phase and cursor or exact item
for locked work. Add System Program and writable funding signer for PDA
creation. Reject missing, reordered, duplicate or substituted records.

| Transition | Additional required evidence |
| --- | --- |
| Open / vote / finalize | Open uses committed roster, opener voter and next ballot. Vote uses pinned roster, voter and fresh vote. Finalize uses stored ballot counts alone. |
| Acquire / queue / recover | Use common inputs alone, including canonical winning ballot for queue or recovery. Keep legacy approval evidence normalized there before enabling writes. |
| Scan / disposition / successor | Expected inventory page and proposal, receipt, affected target and request if applicable. Successor also needs new proposal and append page. Preallocate receipts during scan. |
| Execute | Proposal, receipt and canonical target. Automation uses the action's [validated accounts](../src/automation.rs), including deployment evidence, dispatch authority and exact spec roles. Timeout omits provider inputs. |
| Stage budget / decide | Stage uses page, proposal, receipt, entry, budget, versioned target and for withdrawals request, ending voter, staged voter and liability. Decide uses budget, vault and mint against control's complete counts and totals. |
| Pay | Accepted budget and liability or earned rebate liability, bound vault, mint, authority, destination and SPL Token program. Match token owners and mint. Update receipt status in liability and totals atomically. |
| Stage members / publish | Committed and staged roster and configuration, current voter pair and member for staging, ending benefit charges accumulated in the staged voter during budget staging where applicable. Publish uses roots, budget, vault, mint and earned rebate record when funded. |
| Reconcile / refund | Sealed roster, next voter, accepted charge evidence and claim or indexed liability and its decision record. Refund uses verified claim and the same validated token path. |

## Capacity check

Run `node --test apps/testing/test/adr11-bounds.test.ts` or `npm test`.
At the reference rent schedule of 6,960 lamports per byte including 128
overhead bytes, 128/256/512 bytes require 1,781,760/2,672,640/4,454,400
lamports respectively. Fund actual rent via Rent.minimum_balance at
creation. Each voter costs another 2,672,640 per retained version. Split
allocations across permissionless steps, each below 10 KiB growth.

Require a one-item path with at most 26 instruction metas and 64 bytes
of data including discriminator. The install case allows 11 existing
accounts plus control, ballot, receipt and 12 provider roles. Read staged
payloads by key. With separate payer, executor, two compute budget
instructions and distinct keys the [legacy packet](https://solana.com/developers/docs/core/transactions/transaction-structure)
uses 1,207 of 1,232 bytes. Another distinct meta costs 33 bytes and fails.
Reject unsupported shapes before voting. Recheck real IDL serialization,
cluster rent, compute and CPI depth during rollout. This synthetic packet
checks wire capacity only.

## 11.09 ballot storage and rollout notes

The program uses the existing 11.03 publication model to store the roster
on the canonical pool and voter history on the canonical member. No extra
roster or voter PDAs need initialization or traversal at opening. The pool
version begins at one and advances with ordinary membership and contribution
commits and once per published successor. Control mirrors the ballot sequence
on every opening and samples the pool roster at acquisition and publication.
Use the committed pool as the authoritative source between transitions.

- The Pool Borsh prefix grows by 64 bytes to a maximum of 672 including
  the discriminator. Appended fields are roster version (u64), active funded
  and contributor counts (two u32), ballot sequence and pinned version
  (two u64), winning deadline and pinned notice (two i64), and configured
  duration and notice (two i64). The closure tally starts at 672, edit
  history at 729 and total space is 825. Creation takes an appended optional
  timing pair, with both values defaulting to 86,400 seconds.
- Member retains both 317-byte images and the eight-byte selector. At byte
  642 append two records, each a u64 version and funded and contributor
  booleans. Total space is 662. Preserve the pinned vote and the ending
  version independently. The latter covers ballots opened between a wallet's
  staging batch and publication. A wallet unchanged since opening uses its
  committed image. New wallets record ineligibility for earlier versions.
- The ballot and vote PDAs retain the seeds and allocations above. Append
  fallback (bool) and opening time (i64) after the ballot result. A vote
  receipt with schema one is immutable. Opening after a loss supplies the
  previous ballot so an expired loss can be recorded in the same instruction.
  Crossing the threshold atomically mirrors W on the pool. Until W it has
  no effect. From W ordinary writes reject even without finalization.

Before upgrading existing deployments, 11.12 must migrate the old fixed
offsets and any staged images, initialize voter counts and history, and
normalize legacy approvals. New closure votes use the independent path.

### Rebate accounting (11.08)

A distinct approved withdrawal counts once when the budget irrevocably
accepts it. This replaces ADR 0010's paid-only rule. The results pass,
later transfers and retries add no withdrawal units. Payment order cannot
change the cycle's operation count. Apply the ending rate and cap once,
after reserving the entire accepted amount.

The existing pool withdrawal reserve holds the sum of Control's outstanding
withdrawals and earned rebates. Subtract that sum once from gross conferred
capital and available cash. Before publication only the working pool has
the provisional benefit and capital deduction. Discarding it at recovery
leaves earlier earned rebates and accepted withdrawal charges intact.

For a positive rebate, completion takes one writable PDA derived from
`["rebate", pool, transition as u64 LE]`. Publication restores gross capital
and reserves the same amount, preserving the net closure basis. It records
the signing cranker and vault mint without a transfer. Anyone can call
`collectRebate` with a matching token account owned by that cranker.
Collection atomically reduces gross capital and reserve in all live images
and marks the receipt paid. A failed transfer leaves the receipt unpaid.
`last_rebate_paid` reflects collection only for the latest completed cycle.
Zero or unfundable rebates need no PDA.

### Closure queue (11.10)

The canonical Pool mirrors W and notice. Control.queued_boundary stores the
nonzero transition ID, including the next ID if acquisition still needs
inventory indexing. Open in that case permits indexing and acquisition of
that transition only. A failed transaction cannot persist a queue, so
always derive priority and R from the committed mirror, even before
finalization. When W precedes B and nothing is active, finalization seals
immediately. A new independent vote never changes the staged member plan,
operation count or rebate. After verifying the plan, publication seals the
successor and hands ownership to closure atomically. The closure owner must
reconcile before distribution (11.11).

AttemptAutomation now locks both pool and control for writes. Legacy
ClosePool proposals use execute_close_pool with the control PDA before the
optional vault, including for finalization of unfinished votes. Preserve
the weighted vote and original deadline electorate. The stored chain
deadline supplies the fallback when cycles stall. The immutable timelock
subtracted from executable_after recovers approval time. At normalization
convert remaining cycles using the frozen duration and retain the later
notice end, crediting elapsed time. Before enabling ordinary writes, 11.12
must normalize existing approvals into one canonical request and preserve
the source evidence. New pools cannot submit ClosePool proposals.

### Recovery and reconciliation (11.11)

Call `recover_closure(expected)` with pool, control, the writable canonical
rollover PDA (even when unallocated) and any signing cranker. Match the same
checkpoint as a rollover batch, including the payment-sensitive batch number.
The winning mirror pins R before anyone finalizes. At R, taking ownership
invalidates further batches. Keeping the transition number preserves the
identity of committed liabilities. The sealed cycle selects all published
member images and the committed pool extensions, excluding unpublished exit
weights, configuration, surplus deductions and planned rebate charges.

### Journal reconciliation (12.08)

Sealing disables spending and successors immediately. Anyone may submit
`reconcile_closure(batch)` with the writable pool and control, then the vault.
The existing 512-byte Control allocation stores the new fields in its zeroed
suffix. Existing pools start unverified, including previously tallied pools.
No migration of accepted budgets or requests is needed for ADR 0011 accounts.

1. Supply the canonical budget and rebate PDAs for transition
   `audited_transition + 1`, including unallocated addresses. Append up
   to four consecutive liability and writable request pairs starting at
   `liability_cursor`. Repeat the transition until its range is exhausted.
   Verify each accepted receipt against the request and decision. The sum
   of paid entries must match the recorded paid amount and the remainder
   must match the reserved amount. Count the earned rebate only when the
   range completes. Interrupted staging can extend the historical tail
   without creating any payment authority.
2. After the last transition, supply up to eight writable request PDAs from
   `request_cursor` through the exclusive `next_request_id` bound. Submit
   one empty batch for a pool with no transitions and no requests. Match
   indexed requests to the accepted receipt count and retire unaccepted
   approvals as `PoolClosed`. Historical proposals and failed outcomes
   remain evidence. Match an approval to a payment by request **and**
   transition so a delayed duplicate cannot claim a later acceptance.
3. Compare audited withdrawals and rebates independently against Control
   and the combined pool reserve. A payment advances the batch number.
   If already inspected, its receipt also updates the audited prefix and
   any unfinished range. Refresh the checkpoint before resuming.

Tally uses writable Control after the vault. Follow the committed roster and
saved exit weights unless automatic closure already published a complete
tally. Both refund instructions append read-only Control after the token
program. Closure refunds and eviction escrow payments during closure require
a verified journal, completed tally, balanced reserves and elapsed notice.
The shared client resumes these batches before claiming. Neither voting nor
sealing needs a journal scan or a proposal page.
