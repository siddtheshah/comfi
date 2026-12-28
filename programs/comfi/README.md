# ComFi Anchor program

ComFi holds pooled USDC in a PDA-owned token account. Spending requires a current allowance or a one-time approval. Separate instructions govern enrollment, member refunds and the completing cranker's optional rebate.

## Prerequisites

- Rust stable and `cargo`
- Solana CLI (use Devnet/localnet during development)
- Anchor CLI compatible with Anchor `1.1.2`
- Node.js 22 or later for workspace tests, the shared planner and localnet scenarios

The repository already provides the root `Anchor.toml`, a matching program
keypair, and localnet configuration. Build from the repository root:

```shell
anchor build
```

The current WSL toolchain is Anchor `1.1.2` and Solana CLI `3.1.10`, matching
the workspace pins. `anchor build` produces the deployable SBF artifact and
IDL in `target/`.

`anchor test --skip-build` does not exercise a deployment because this workspace
does not yet define an integration-test script. Use the repository's
`skills/comfi-solana-validation/SKILL.md` workflow for an isolated localnet
deployment check. Do not deploy to Devnet or Mainnet without explicit approval.

## Security boundary

- `GlobalConfig` pins the sole accepted USDC mint and treasury token account.
- `Pool` is the authority of its associated-token vault; neither the global
  administrator nor a creator receives a vault token allowance.
- Withdrawal terms are immutable. Standalone spends require a current
  `SpenderCycle` cap. Only `roll_cycle` can transfer a one-time approval.
- One `VoteReceipt` PDA prevents double voting. Proposal approval is delayed by
  an explicit timelock.

This scaffold is **not audited** and must not manage production funds.

## Public instruction contract

| Instruction | Signer / key arguments | Result |
| --- | --- | --- |
| `initialize_global_config` | administrator, USDC mint, treasury ATA | Initializes the immutable-mint registry. |
| `update_global_config`, `pause_new_pool_creation` | administrator | Changes registry metadata / stops only future pools. |
| `create_pool` | creator, creator USDC ATA, `CreatePoolArgs` | Pays the enrollment fee and creates the PDA vault and admin member. The initial deposit funds the admin only if it covers the obligation. |
| `join_pool` | user, user USDC ATA, `JoinPoolArgs` | Adds a funded member and stores alias hash + encryption public key. |
| `deposit` | member, source USDC ATA, amount | Transfers native USDC into that pool vault. |
| `request_automation_withdrawal` | active installation, instance PDA signer, rent payer, `WithdrawalArgs` | Creates the same immutable USDC request as a member. |
| `execute_automation_spender_limit` | executor, active installation, approved `SetSpenderLimit` | Sets the current `SpenderCycle` cap without adding a member. |
| `spend_automation` | funded member, active installation, capped request | Uses the shared vault transfer and allocates accounting benefit across all funded members. |
| `request_withdrawal` | spender/admin member, recipient, amount, hash, proposal flag | Records an immutable request; no funds move. |
| `create_proposal`, `vote`, `finalize_proposal` | eligible member | Creates, votes on, then resolves an action after deadline/timelock. |
| `execute_spender_limit` | any executor + passed `SetSpenderLimit` proposal | Creates/updates the spender's current-cycle cap. |
| `spend` | funded executor, requester's member/cycle, capped request | Performs the guarded vault transfer. |
| `set_alias`, `roll_cycle` | member / any cranker signer | Member-funded alias update / advances a monotonic accounting cycle. |
| `sponsored_join_pool` | joining member (`user`) | Fronts own SOL setup fees, creates a one-time member-to-pool association, and receives a fixed USDC reward from the pool's USDC enrollment budget. |

Clients should derive accounts from the PDA seeds documented beside each account
type in `src/lib.rs`, fetch the pool's vault ATA from `Pool.vault`, and pass
only the canonical native-USDC mint stored in `GlobalConfig`.

### Rollover funding and proposal inventory

The first indexing or rollover transaction creates a per-pool progress PDA
with seeds `["rollover", pool]`. A fresh pool has no pages and starts at
proposal ID zero. Before member processing, call `index_rollover_proposals`
with consecutive read-only proposal PDAs starting at `next_unindexed`.
The program verifies each address and skips executed or rejected proposals.
Each page holds 64 unresolved IDs and uses seeds
`["rollover-inventory", pool, page.to_le_bytes()]` with a zero-based u64
page number. The submitting cranker funds rent on first use. The
[shared planner](../../apps/shared/rollover-inventory.ts) reads confirmed
progress after each batch and limits submissions to the free page space.

Call `scan_rollover_withdrawals` with the current cycle, page and confirmed
cursor while the active phase is `Proposals`. Supply
writable proposals in ID order. Include the installation after each open
or queued governed action and the request after each open, queued or
executable withdrawal. For an open or queued vote whose deadline cycle has
passed, include the deadline electorate after any installation and before
any request. This lets an unlocked pool revisit votes missed during a lock.
When the compacted output page precedes the input
page, supply that writable output page before the proposals. Stop at either
page boundary. Only the first `unresolved_count` entries remain live after
the scan. Pages are reused.

The first scan batch freezes the cutoff, electorates, lock, timing, funded
count and spendable USDC. With no unresolved IDs the first member batch
captures these values directly. The scan resolves eligible votes, checks
new and existing approvals together and retires rejected or executed IDs.
`ready_count` tracks executable proposals past both delays. `blocked_count`
tracks locked or expired unresolved votes and locked executable actions.
Other retained items are pending.

Each distinct pending request due at the frozen cutoff contributes once
to the widened `due_amount`. An affordable set reserves the entire sum.
The progress PDA keeps the original decision. The Pool's
`withdrawal_reserve` tracks the balance still owed. Capped spends must
leave both the reserve and non-conferred capital intact. Neither a rebate
estimate nor a later deposit changes the funding decision.

A shortfall resets the cursors for a second pass over the retained IDs.
While the phase is `Shortfall`, call `fail_rollover_withdrawals` with the
same page rules and supply a request only after an executable withdrawal
proposal. The program marks every due approval and its request
`FundingFailed`. Duplicates count once. Member processing waits until
the failed count and amount match the original due set. Failure adds no
benefit or rebate units. A shortfall cannot be retried as a standalone spend.

Pass writable progress and vault accounts to `roll_cycle`. The scan links
distinct due requests in reverse proposal ID order. A duplicate due approval
becomes `Superseded`. In `Payments`, supply the approval at `next_payment`,
its request, requester member or installation, exact recipient token account
and SPL Token program. For an automation append its implementation program
and derived upgradeable ProgramData address. The approval, request, member
and destination must be writable. The cranker needs no membership.

Each call transfers one full payment, records the ending members' benefit,
reduces the live reserve and commits both statuses together. A verified
invalid recipient or ineligible requester yields `PaymentFailed` without
a transfer or benefit. Missing or substituted accounts and transaction errors
leave the same payment for retry. Pool locks defer approvals. The next scan
drops terminal entries.

### Actions, claims and completion

Use [the settlement planner](../../apps/shared/rollover-settlement.ts) and the
[governance effective dates](adrs/0010-governance.md) when constructing batches.
Keep the same program and pool across all batches. Refresh confirmed progress
after a submission, including when a signature times out.

- **Actions** revisits retained IDs in ascending order after payments. Supply
  the inventory page, writable proposal and action-specific accounts. Each vote
  resolved and each approved action successfully executed earns one unit.
  An already executed proposal earns nothing. Provider jobs remain independent.
- **Planning** follows the linked roster and projects quorum, departures and
  closure. The program counts the cycle, remaining member updates and required
  closure entries once. It caps the widened product of rate and total units,
  then reserves the full amount or zero. A member funded in the ending cycle
  shares the benefit of each successful payment and funded rebate equally,
  even when departing. Incoming members first funded next cycle are excluded.
- **Members** updates the linked list. Include the previous retained member on
  resume. **Terminal** retires any unpaid delayed approvals on closure. During
  **Outcomes**, `record_withdrawal_failure` writes the PDA derived from
  `["withdrawal-outcome", approval]`. Continuing pools link to a new vote on
  the same terms with zero votes in the new cycle. Failure handling earns no
  execution units.
- **Closure** tallies linked entries in bounded batches using the vault net of
  any reserved rebate. Claims remain unavailable during rollover. A separate
  close must wait for the boundary and outstanding approvals. Between cycles,
  a standalone close preserves the last payout record and earns no rebate.
- **Completion** checks the committed count and exhausted cursors. For a funded
  payout supply a writable USDC account owned by the completing cranker and
  the SPL Token program. Invalid accounts abort the batch. Another wallet
  can resume. Zero payouts complete without a deferred claim. Read
  `last_completed_cycle`, `last_completed_operations` and `last_rebate_paid`
  together. SOL costs and rent are paid by each submitting wallet.

Use fresh development pools and regenerate the IDL for this layout.

Run `node scripts/test-closure-claims.mjs "$COMFI_LOCALNET_RPC" funding`
with `COMFI_LOCALNET_STATE_DIR` set to an isolated testing deployment to
exercise the 100, 110, 111 and 112 USDC cases with competing crankers.

### Proposal electorate at rollover

The first member batch copies the frozen electorate into the PDA derived
from `"cycle-electorate"`, the pool address and the little-endian ending
cycle as a `u64`. The cranker pays rent on creation.

While voting is open, manual threshold finalization uses the current electorate.
After the deadline cycle, pass its electorate PDA as a read-only remaining
account. For governed automation proposals, the installation stays first among
the remaining accounts. A vote already resolved by the scan cannot be
finalized again. Pool and installation timelocks must be between zero and
`i64::MAX / 2` seconds to leave room for the cutoff timestamp.

### Creator principal accounting

A creator's initial deposit below the obligation counts as surplus. Deposits
can bring that surplus up to the obligation, and rollover converts it to
conferred capital. The same surplus balance determines senior refund principal
after a loss of funding, pause, or departure.

For older pools with a partial initial deposit missing from the creator's
surplus, the program reconciles the balance when an active creator is the sole
linked member. It excludes unpaid eviction escrow from the aggregate reserve.
Older pools that still have multiple linked members need a verified
reconciliation of member balances before the missing principal can be assigned.

## Architecture Decision Records (ADRs)

Key architectural decisions, economic mechanisms, and security invariants are recorded under [`adrs/`](adrs/README.md):
- [ADR 0001: Fair Closure Algorithm](adrs/0001-fair-closure-algorithm.md) — Multi-cycle liquidation waterfall, $O(1)$ cumulative spend-benefit streaming accumulator, and anti-cartel settlement.

- [ADR 0010](adrs/0010-pool-rebate-eligibility.md) covers settlement order, eligibility and operation counts.

## Security Vulnerability & Audit Tracker

> [!WARNING]
> This program has identified security vulnerabilities that allow unauthorized control or extraction of vault funds. The following tracker logs active findings from the adversarial security audit for systematic remediation.

### Vulnerability Status Matrix

| ID | Severity | Status | Title | Affected Area |
| :--- | :--- | :--- | :--- | :--- |
| **VULN-01** | `CRITICAL` | Policy updated | Spend attribution and recipient authorization | [`src/pool.rs`](src/pool.rs) |
| **VULN-02** | `CRITICAL` | `[x] Remediated` | Vote Threshold Scale / Basis Point Confusion Enabling Single-Vote DAO Takeover | [`src/pool.rs`](src/pool.rs), [`src/deployer.rs`](src/deployer.rs) |
| **VULN-03** | `CRITICAL` | `[x] Remediated` | Timelock Bypass in Cycle Rollover (`process_cycle_proposals`) | [`src/pool.rs`](src/pool.rs) |
| **VULN-04** | `CRITICAL` | `[x] Remediated` | `sync_surplus` Lockout on Closure Enabling Senior Tier Drainage | [`src/pool.rs`](src/pool.rs) |
| **VULN-05** | `HIGH` | `[x] Remediated` | Governance `ApproveWithdrawal` Permanent Deadlock | [`src/pool.rs`](src/pool.rs) |
| **VULN-06** | `HIGH` | `[x] Remediated` | Inline Spender Cycle PDA Derivation Mismatch Bricking Limits | [`src/pool.rs`](src/pool.rs) |
| **VULN-07** | `HIGH` | `[x] Remediated` | Production `testing_enabled` State Tampering & Permissionless Handlers | [`src/deployer.rs`](src/deployer.rs), [`src/pool.rs`](src/pool.rs), [`src/lib.rs`](src/lib.rs) |
| **VULN-08** | `HIGH` | `[x] Remediated` | Recurring Member Deposits Diverted to Non-Conferred Surplus | [`src/pool.rs`](src/pool.rs) |

---

### Detailed Findings & Remediation Plan

#### VULN-01: Spend attribution and recipient authorization

Spending under a governance-approved cycle cap still requires the requester’s
wallet to own the recipient account. The pool records the spend amount as
shared benefit across the other funded members. If the requester is the sole
funded member, there are no benefit recipients for that spend. Withdrawals
approved by a proposal share benefit across every funded member, including the
requester. Closure divides the junior balance among positive claimants as described in
[COMFI-AUD-03](../../ISSUES.md#comfi-aud-03--junior-closure-refunds-can-still-depend-on-claim-order).

#### [x] VULN-02: Vote Threshold Basis Point Confusion (CRITICAL)
- **Location**: [`src/pool.rs`](src/pool.rs), [`src/deployer.rs`](src/deployer.rs)
- **Impact**: `required_votes_for_pool` treats any `vote_threshold <= 100` as percentage basis points (`threshold * 100`). Setting `vote_threshold = 2` (intended as 2 members) evaluates to 200 bps (2%). In pools with $\le 50$ members, `(50 * 200 + 9999) / 10000 = 1`. A single attacker can pass any proposal alone and drain the vault.
- **Remediation**:
  1. Enforced that `vote_threshold` must strictly fall within `100..=10_000` basis points across pool creation and configuration proposals; rejected ambiguous values below 100 bps with `ComfiError::InvalidVoteThreshold`.
  2. Enforced strict majority floor (`5001` bps) for critical proposals (`SetSpenderLimit` and `ClosePool`), preventing single-member DAO takeover in small pools.

#### [x] VULN-03: Timelock Bypass in `process_cycle_proposals` (CRITICAL)
- **Location**: [`src/pool.rs`](src/pool.rs)
- **Impact**: Proposals processed during `roll_cycle` transition directly to `ProposalState::Executed`, executing configuration changes, spender limits, and pool closures instantly without observing `pool.timelock_seconds`.
- **Remediation**:
  1. Removed immediate inline execution of proposals in `process_cycle_proposals`. All passing proposals transition strictly to `ProposalState::Executable` with `executable_after = clock.unix_timestamp + pool.timelock_seconds`.
  2. Added dedicated `execute_close_pool` instruction handler and account context, requiring explicit post-timelock execution.

#### [x] VULN-04: `sync_surplus` Lockout on Closure (CRITICAL)
- **Location**: [`src/pool.rs`](src/pool.rs)
- **Impact**: `Member::sync_surplus` guards with `!pool.is_closing`. When `claim_closure_refund` runs, `pool.is_closing` is already true, making `sync_surplus` a no-op. Members who paid advance surplus for future cycles can participate in those cycles, consume pool funds, and still withdraw their surplus as senior Priority 1 debt on closure.
- **Remediation**:
  1. Removed the `!pool.is_closing` blocker in `sync_surplus`, allowing surplus from elapsed cycles to be correctly consumed into conferred capital and adjusting `total_non_conferred_capital` and `total_conferred_capital` accurately before basis settlement.

#### [x] VULN-05: Governance `ApproveWithdrawal` Deadlock (HIGH)
- **Location**: [`src/pool.rs`](src/pool.rs)
- **Impact**: `spend` unconditionally requires `ctx.accounts.spender_cycle` where `next_spent <= cycle.cap`. A one-off withdrawal passed and approved by governance fails with `SpendLimitExceeded` or uninitialized account error if the member does not have an active spender limit for that cycle.
- **Remediation**:
  1. Made `spender_cycle` an `Option<Box<Account<'info, SpenderCycle>>>` in `Spend<'info>`.
  2. One-time approvals now settle exclusively in `roll_cycle` without a `SpenderCycle`. Standalone spending always requires a cap.

#### [x] VULN-06: Inline Spender Cycle PDA Derivation Mismatch (HIGH)
- **Location**: [`src/pool.rs`](src/pool.rs)
- **Impact**: Passing an existing `SpenderCycle` from an old cycle in `remaining_accounts` mutates `sc.cycle = pool.current_cycle` and sets the proposal to `Executed`, but the PDA address remains tied to the old cycle seed. Subsequent `spend` calls look for the new cycle seed, which does not exist, permanently bricking the limit.
- **Remediation**:
  1. Removed inline mutation of `SpenderCycle` in `process_cycle_proposals`.
  2. Required explicit initialization through `execute_spender_limit` using the proper seeds for the active cycle.

#### [x] VULN-07: Production `testing_enabled` State Tampering (HIGH)
- **Location**: [`src/deployer.rs`](src/deployer.rs), [`src/pool.rs`](src/pool.rs), [`src/lib.rs`](src/lib.rs)
- **Impact**: `testing_enabled` can be enabled in production. Test instructions (`test_set_cycle`, `test_advance_cycles`, `test_finalize_proposal`) lack signer checks, allowing any third party to tamper with cycles and proposal states.
- **Remediation**:
  1. Added `testing = []` feature flag to `Cargo.toml`.
  2. Gated all test instructions (`test_set_cycle`, `test_advance_cycles`, `test_finalize_proposal`, `test_force_proposal_state`), account structs (`TestPoolOnly`, `TestFinalizeProposal`, `TestMemberOnly`), and `pool.testing_enabled` state under `#[cfg(any(test, feature = "testing"))]`.

#### [x] VULN-08: Recurring Member Deposits Diverted to Non-Conferred Surplus (HIGH)
- **Location**: [`src/pool.rs`](src/pool.rs)
- **Impact**: For already-funded members, all additional deposits in `deposit` are routed to `surplus_amount` with `delta_conferred = 0`. The pool's `total_conferred_capital` is starved and not updated until a subsequent cycle's `sync_surplus` runs, preventing legitimate operations.
- **Remediation**:
  1. Added `funded_cycle` tracking to `Member`.
  2. Updated `deposit` to recognize recurring deposits for current unfulfilled cycle obligations, attributing them directly to `total_conferred_capital` and updating `member.funded_cycle = pool.current_cycle`.



