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
| `execute_automation_spender_limit` | executor, active installation, approved `SetSpenderLimit` | Rejects standalone changes. Use the collective budget. |
| `spend_automation` | funded member, active installation, capped request | Uses the shared vault transfer and allocates accounting benefit across all funded members. |
| `request_withdrawal` | spender/admin member, recipient, amount, hash, proposal flag | Records an immutable request; no funds move. |
| `create_proposal`, `vote`, `finalize_proposal` | eligible member | Creates, votes on, then resolves an action after deadline/timelock. |
| `execute_spender_limit` | any executor + passed `SetSpenderLimit` proposal | Rejects standalone changes. An accepted grant applies in the successor cycle. |
| `spend` | funded executor, requester's member/cycle, capped request | Performs the guarded vault transfer. |
| `set_alias`, `roll_cycle` | member / any cranker signer | Member-funded alias update / advances a monotonic accounting cycle. |
| `cancel_enrollment` | original pool creator | Recovers the remaining USDC and rent from a legacy reward budget. New budgets and sponsored joins are disabled. |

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

Use `runRollover(program, pool, snapshot, cranker, options)` from that
planner for one boundary. The snapshot contains the published currentCycle,
nextProposalId and vault. Use `maxBatches: 1` to step a single transaction.
The planner reads pool, control, progress and chain clock together. Each
phase write carries the expected owner, phase, transition, published cycle
and batch. An uncertain response requires a new read. Continue only from
confirmed progress. A payment can change the batch without moving the cursor.

| Stage | Operator checks |
| --- | --- |
| Proposals | Scan the frozen inventory. The quorum decision and cutoff are fixed. Supply the ordered electorate, target and receipt accounts selected by the planner. |
| Actions and Effects | Process independent proposals and attempt providers separately. A reverted call leaves its receipt pending. Try unrelated installations and resume the pending ticket before expiry or record its elapsed window afterward. Inspect `waiting` and `errors`. |
| Budget and BudgetResults | Stage all eligible financial edits, then decide the group. Acceptance adds the full withdrawal reserve and ending benefits. Count each distinct accepted request once. An outstanding request needs an accepted budget range and a matching liability before payment. |
| Outcomes and Terminal | Record failures and retire terminal approvals where required. A scheduled successor needs a new vote with current eligibility and zero inherited votes. Closure suppresses new votes. |
| Planning, Members and Closure | Follow staged links, including the predecessor on resume. The published cycle still selects the old member image. Preserve senior principal and escrow while computing claims. |
| Completion | Publish once. Supply the rebate PDA for a positive earned rebate. The publishing wallet is the immutable beneficiary. A zero rebate still requires publication. |

### Keeper and console

Run `npm run keeper:crank -- --once` against the matching deployment with
`COMFI_RPC_URL` and `COMFI_LOCALNET_STATE_DIR` set. The latter contains
the local cranker keypair. Omit `--once` for polling. The keeper checks
winning votes even on otherwise idle pools, handles expired recovery,
tries accepted payments and earned rebates separately, and materializes
eligible successor votes. A one-pass invocation reports failures after
trying the other pools and destinations. Check the receipt after an
uncertain confirmation before signing again.

The [local console](../../apps/testing/src/backend/localnet.ts) accepts
these actions through `executeAction`. Supply poolAddress and the local
walletName for the chosen signer, or crankerWallet for roll_cycle.

| Action | Additional input or result |
| --- | --- |
| `rollover_status` | Select a wallet with `walletName`. Inspect `wallet.unrealized` in atomic USDC, `canNominate`, `canNominateNext` (if blocked), `canObject`, ballot nominator, deadline, result, `no` and `objectionsRequired` through completed cycles. Track `control.journalVerified`, `refundPhase`, `wallet.refundClaimed` and `wallet.escrowOutstanding` alongside the queue, notice and unpaid liabilities. |
| `create_proposal` | Optional policy contains blocking, deferCycles and reproposeAfter. Specify null for absent cycle counts. Supplied counts must be 1–366. Only eligible nonfinancial configuration votes can block. |
| `roll_cycle` | Optional chunkSize and allChunks. Check published and waiting before continuing. |
| `settle_withdrawal` | Liability index. The recipient is fixed. |
| `collect_rebate` | Transition ID and optional destination owned by the recorded cranker. |
| `materialize_successor` | The failed predecessor's proposalAddress. |
| `open_closure_ballot`, `vote_closure`, `finalize_closure_ballot` | Use `approve: false` to object or `true` to support. A changed choice revises the standing vote. Finalization is permissionless after the exclusive voting deadline. |
| `recover_closure` | Available at the winning deadline plus 14,400 seconds if the owed boundary remains incomplete. |

Use decimal strings for large identifiers. A payment or rebate transfer
reduces cash, gross conferred capital and the combined reserve together.
Only a paid receipt confirms collection. A winning vote seals immediately
when no boundary was due. Otherwise publish directly into closure or use
recovery to discard only unpublished changes. Tally the committed roster
with pool, vault and control before distribution. Both refund paths check
the notice deadline. See [bounds and layouts](adrs/0011-bounds.md) for
the transaction account lists and [rollout](../../fixtures/adr11/README.md)
for deployment compatibility.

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

- [ADR 0011](adrs/0011-rollover-liveness.md) supersedes the rollover, withdrawal and closure rules above.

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





### Verify closure on isolated localnet

Build with `anchor build -p reference_automations` and `anchor build -p comfi -- --features testing`.
Run `npm run check:idl`, then `bash scripts/adr11-localnet.sh ballot` to compare
one standing objection with zero turnout. The fixture advances the deadline in
a new genesis and uses a nonmember to finalize both ballots. Run
`bash scripts/adr11-localnet.sh closure` for settlement, recovery, notice and
claim ordering. See [ADR 0013](adrs/0013-closure-objections.md) for the voting rules.
