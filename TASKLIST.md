# ComFi task list

- [ ] [Claimed: Codex-Backlog | Deadline: 2027-01-02T03:05:00Z] Refresh TASKLIST for fresh deployments, outstanding findings, closure nominations, wallet, onboarding, rollover reports and the agent CLI.

## ADR 0012 implementation scope

- [x] [Completed: Codex-ADR12] **12.00 — Wallet onboarding decision and cleanup plan**. Record ADR 0012, the sponsored enrollment retirement backlog and the fund safety findings from the ADR 0011 review.

[ADR 0012](programs/comfi/adrs/0012-wallet-onboarding.md) retires the joining reward. [F1–F4](ISSUES.md) track the fund safety review. Tasks 12.07–12.09 are independent ADR 0011 follow-ups and can start immediately.

### Protect existing funds and retire sponsorship

- [x] [Completed: Codex-Inventory] **12.01 — Inventory enrollment balances (F1)**. Verify retained program IDs, budget accounts, creator keys, vaults and balances against deployment records. Record evidence for empty deployments and flag inaccessible ledgers. Reconcile credits, rewards and returns before removing any exit. [Inventory and limits](fixtures/adr12/README.md)
- [x] [Completed: Codex-Recovery] **12.02 — Preserve creator recovery (F1)** (after 12.01). For retained budgets, fix cancellation under closure ownership before disabling legacy access. Test ordinary cancellation, rejection during rollover and queued closure, immediate seal, handoff, expired recovery, empty budgets, frozen transfer retry, wrong signer/mint/vault, duplicate cancellation and unchanged pool balances. Document a verified no-budget outcome if applicable.
- [x] [Completed: Codex-Retire] **12.03 — Retire program reward paths** (after 12.02). Disable fund_enrollment and sponsored_join_pool together. Remove unused reward accounts, seeds, events, errors and exports from fresh builds. Remove cancel_enrollment only where no budget depends on it. Regenerate IDL and fixtures. Verify legacy calls cannot create commitments and ordinary open and vouched admissions still work.
- [x] [Completed: Codex-Callers] **12.04 — Clean up callers and quotes** (after 12.03). Remove enrollment reward and sponsored-slot dependencies from the sponsor API, scripts, workspace commands, fixtures, tests and guides. Check consumers before retiring shared capacity tooling. Preserve historical sponsored deposit decoding and test old transactions. Keep independent automation and rollover rewards.

### Support both wallet choices

- [x] [Completed: Codex-Profiles] **12.05 — Authorize and verify profile links**. Implement ADR 0006 account creation and linking prerequisites for both flows. Require explicit external wallet consent and proof of control. Automatically attach a new app wallet during authorized setup. Verify confirmed readback, recovery and idempotent retry. Reject stale or replayed proofs, profile substitution and missing signatures. Store no wallet secret in the profile.
- [x] [Completed: Codex-Onboarding] **12.06 — Unify onboarding in the app** (after 12.05). Offer external connection or app-wallet creation with backup and recovery. Resume interrupted linking without generating a second wallet. Test insufficient SOL and USDC, cancellation, recheck, wallet switching, approved invitations and open admission. Confirm identical pool rules and no implicit membership, transfer or signing rights.

### Resolve settlement findings

- [x] [Completed: Subagent-Payee] **12.07 — Specify and verify payment intent (F2)**. Decide and document token-address versus wallet-owner authorization. Display the approved payee semantics before voting and enforce them through acceptance and settlement. Test changed authority, third-party payees, frozen or recreated accounts, wrong mint and destination, and post-closure retry. Preserve existing liabilities without redirection or duplicate payment.
- [x] [Completed: Subagent-Journal] **12.08 — Reconcile closure from the journal (F3)**. Add bounded permissionless reconciliation after immediate seal, publication and recovery. Retire unaccepted approvals and provisional holds once, suppress successors and preserve accepted withdrawals and earned rebates. Verify paid plus outstanding equals accepted before refunds. Test missing proposal pages, interrupted batches, payment races, mismatched reserves and claim-order independence. Keep voting and sealing available.
- [x] [Completed: Codex-Notice] **12.09 — Pin the closure reason and notice (F4)**. Reproduce automatic closure before, at and after a ballot deadline. Apply the governing notice once, preserve voted and legacy delays, and verify both member and eviction refunds under late finalization.
- [x] [Completed: Subagent-Release] **12.10 — Verify release readiness** (after 12.04, 12.06–12.09). Run Rust, IDL, workspace, browser and isolated localnet checks. Publish wallet parity, balance reconciliation, legacy exit and closure evidence. Update [open findings](ISSUES.md) only with verified outcomes. Record unresolved deployments and prevent upgrades that could strand balances.

## ADR 0011 implementation scope

[ADR 0011 — Rollover liveness and conditional proposals](programs/comfi/adrs/0011-rollover-liveness.md) is proposed and implemented on `next-release` for fresh pools. See the [release checks](programs/comfi/adrs/0011-verification.md). [ADR 0010 implementation history](#adr-0010-implementation-scope) records the prior baseline. The latest settlement revision supersedes the earlier instruction to divert immediately on retry.

**Settlement rule.** A winning closure vote queues behind one active or already-due rollover. Give that boundary its full attempt. Hand the lock directly to closure on completion or recover at the last committed checkpoint after the bounded deadline. Accepted withdrawals remain payable in either case.

### 1. Define the transition and protect committed state

- [x] [Completed: Codex-ADR11-Bounds] **[11.01 — Protocol bounds and account layout](programs/comfi/adrs/0011-bounds.md).** Specify bounded phase, blocker, ballot, notice and recovery windows, checked time arithmetic and the canonical accounts required for each transition. Document the maximum full attempt duration, including an unstarted boundary. Define versioned roster, ballot, budget, receipt and liability storage. Check rent, account size and worst-case transaction fit.
- [x] [Completed: Codex-Lock] **11.02 — Exclusive rollover lock** (after 11.01). In [pool.rs](programs/comfi/src/pool.rs) and [rollover.rs](programs/comfi/src/rollover.rs), freeze N, the inventory cutoff and the quorum decision before effects. Enforce owner, transition ID, phase and cursor on every write, including automation and standalone paths. Reject ordinary writes and concurrent starts. Allow a different cranker to resume.
- [x] [Completed: Codex-Publication] **11.03 — Staging and publication** (after 11.02). Keep N authoritative while staging N+1 configuration, roster, obligations, electorate and counters. Journal committed effects separately. Publish exactly once after all dispositions and accounting checks pass. Interrupt each batch and fail final publication to verify that only the failed transaction reverts and N stays locked.

### 2. Resolve proposals and settle the budget

- [x] [Completed: Codex-Terms] **11.04 — Proposal terms and merge rules** (after 11.01). Bind base versions, program-derived groups, blocking, deferral and re-proposal terms before voting. Restrict bounded blockers to eligible nonfinancial configuration votes. Merge disjoint fields, resolve conflicts in proposal ID order and validate the resulting configuration. Reject zero obligations, stale targets and standalone budget edits. Test mixed financial and nonfinancial changes.
- [x] [Completed: Codex-Isolation] **11.05 — Isolated execution and retries** (after 11.02, 11.04). Separate [provider execution](programs/comfi/src/automation.rs) from mandatory cursor progress. Verify deployment and authority, enforce fixed windows and distinguish reverted transactions from committed failure, deferral and expiry. Schedule one fresh vote at N+D for each eligible failure, with no inherited votes. Test repeated failures, stale approvals, missing accounts and unrelated progress.
- [x] [Completed: Codex-Budget] **11.06 — Collective budget acceptance** (after 11.03, 11.04). Freeze all due approved financial edits, including eligible deferrals. Deduplicate requests, validate the complete staged budget and reject partial acceptance. Exclude future income and unspent limits from cash commitments. Activate fixed withdrawal liabilities, full reserves and ending-cycle benefit charges together before any transfer. Test conflicts, group deferral, a one-unit shortfall and interrupted staging.
- [x] [Completed: Codex-Payments] **11.07 — Outstanding withdrawals** (after 11.06). Implement one permissionless settlement path during and after rollover, including closure. Bind the original amount, destination, request and mint. Reduce the liability exactly once with a successful transfer. A failed transfer leaves the claim reserved without another vote or benefit charge. Assert accepted amount equals paid plus outstanding after every checkpoint.
- [x] [Completed: Codex-Rebate] **11.08 — Rebate and accounting** (after 11.05, 11.07). In [settlement.rs](programs/comfi/src/settlement.rs), exclude outstanding liabilities once from spendable funds. Count committed work once, protect earned rebates and allow a completing cranker to collect a failed payout later. Verify zero and capped rebates, split batches, duplicate retries and provisional versus earned amounts on recovery.

### 3. Vote independently and transfer the lock

- [x] [Completed: Codex-Ballots] **11.09 — Closure ballots** (after 11.03). Maintain the last committed electorate and separate ballot sequence. Permit opening, voting and finalizing under quorum or rollover lock. Pin eligible contributors, threshold, chain-time deadline and notice. Test duplicate votes, a changed roster, no funded members with eligible contributors, losing ballots and an unfinalized winning ballot.
- [x] [Completed: Codex-Boundary] **11.10 — Complete the owed boundary** (after 11.05, 11.08, 11.09). Check closure before acquisition, each batch, retries and publication. Queue exactly the boundary active or due at the winning deadline. If none is owed, seal immediately. Otherwise finish the full attempt and publish directly into closure. Test a failure followed by successful retry, late finalization and no intervening spend or second rollover.
- [x] [Completed: Codex-Refunds] **11.11 — Recovery and refunds** (after 11.10). Provide a permissionless handoff after the immutable recovery deadline without provider calls or proposal scans. Reject premature recovery, a losing vote and stale writes. Discard only unpublished changes. Reconcile committed benefits, escrow, surplus, payments and rebates against [ADR 0001](programs/comfi/adrs/0001-fair-closure-algorithm.md). Protect unpaid liabilities once and enforce notice before refunds. Race payment, publication and recovery in both orders.

**Deferred.** Specify additional auto-closure rules for empty or unreachable electorates and other degenerate cases separately. Preserve existing automatic triggers. A permanently unusable recipient remains reserved under ADR 0011. No redirection or forfeiture policy is implied.

### 4. Integrate and verify

- [x] [Completed: Codex-Rollout] **11.12 — Rollout and compatibility** (after 11.11). Regenerate the Anchor IDL, account decoders and fixtures. Identify existing deployments and document initialization or migration for each. Preserve legacy approvals, ballot evidence, committed receipts and balances. Test fresh and applicable legacy states before enabling the new paths.
- [x] [Completed: Codex-Callers] **11.13 — Callers and operator visibility** (after 11.12). Update the [shared planner](apps/shared/rollover-inventory.ts), [keeper](scripts/crank-keeper.mjs), console, web, Copilot and MCP. Show effective vote terms, committed versus staged state, outstanding payments, closure queue and recovery deadline. Reconcile uncertain confirmations from chain state. Verify another wallet can resume without duplicate effects.
- [x] [Completed: Codex-Release] **11.14 — Release verification** (after 11.13). Run Rust tests and Anchor builds in production and testing configurations, workspace tests, type checks and browser tests. Extend [settlement](scripts/test-rollover-settlement.mjs), [closure](scripts/test-closure-claims.mjs) and [automation](scripts/verify-automation-localnet.mjs) localnet coverage. Interrupt every phase, exercise persistent provider failure and frozen transfers, and compare final balances, reserves, claims and operation counts across batch sizes and payment orders. Record evidence and outstanding failures before marking implementation complete.

### ADR 0011 design history

- [x] [Completed: Codex-ADR11-Plan] Organize the ADR 0011 implementation backlog, dependencies and verification criteria.
- [x] [Completed: Codex-Settlement] Revise ADR 0011 for a full rollover attempt before closure, committed withdrawal liabilities at budget acceptance and deferred auto-closure rules.
- [x] [Completed: Codex-Retry] Specify atomic batch rollback and approved closure priority between rollover attempts in ADR 0011.
- [x] [Completed: Codex-RolloverLock] Specify a locked multi-transaction rollover with one cycle publication point and voted closure waiting for the same lock in ADR 0011.
- [x] [Completed: Codex-Closure] Revise ADR 0011 for cycle-independent closure and type-based proposal grouping with mandatory budget grouping.
- [x] [Completed: Codex-ADR11] Draft [ADR 0011](programs/comfi/adrs/0011-rollover-liveness.md) for rollover failure isolation, proposal conditions, deferral, re-proposal timing and independent voted closure.

## Execution and fees

The following section records the ADR 0010 baseline. Under ADR 0011, rollover accepts and reserves one-time withdrawals as a group. Any wallet can then deliver each payment with `settle_withdrawal`, including after publication or closure. The completing cranker earns a single rebate at publication and can collect it later.

Follow [ADR 0010](programs/comfi/adrs/0010-pool-rebate-eligibility.md) for eligibility and [ADR 0009](programs/comfi/adrs/0009-execution-and-fee-payers.md) for payment. Completed entries record earlier work, including designs since replaced.

| Pool operation | Examples | Who pays |
| --- | --- | --- |
| Rebate eligible — fulfills an approved proposal or runs the pool's own logic | Apply approved changes, settle a specifically approved withdrawal, finalize votes, update member funding, check quorum, tally closure claims | Schedule in `roll_cycle`. Each cranker fronts SOL. Only the completing cranker can receive the optional USDC rebate based on completed operations, once per pool and ending cycle. |
| Opinionated — expresses a choice or exercises discretion | Propose, vote, join, deposit, leave, request a withdrawal, spend under a cap, claim a personal refund | Initiator pays SOL. No pool rebate. |

One-time member and automation withdrawals (`ApproveWithdrawal`) settle **only in `roll_cycle`**. The initiator pays to request a withdrawal. At the first eligible rollover, check all due withdrawals together. A shortfall fails the entire set. Successful recipients receive the full amount without a settlement fee. Spending under a cap remains initiator-paid.

- [x] [Completed: Codex-Execution] Record the execution and fee-payer decision, revise ADRs 0007 and 0008, and plan the automation, pool and wallet changes.
- [x] [Completed: Codex-Pool-Rebates] Classify pool operations in the task list and ADR 0009. Restrict pool rebates to work performed in `roll_cycle`, payable to the cranker. The initiator pays for every standalone action, including proposing, voting and separate withdrawals.
- [x] [Completed: Codex-Rebate-ADR] Record ADR 0010 and align ADR 0009 and the backlog. Fulfilling approved proposals and running the pool's own rules qualify for a rollover rebate. Opinionated actions are initiator-paid.
- [x] [Completed: Codex-Withdrawal-Policy] Document rollover-only settlement of all one-time withdrawals in the ADRs and backlog. The withdrawer waits for an eligible rollover and pays no settlement fee.
- [x] [Completed: Codex-ADR10-Scope] Scope ADR 0010 alignment against the current program and clients. Break the remaining implementation into ordered tasks with dependencies, open decisions and verification criteria.
- [x] [Completed: Codex-Rollover-Policy] Resolve ADR 0010 and backlog decisions on ending-cycle benefits, collective withdrawal failure on shortfall, fresh proposals for failed payments and settlement before closure.
- [x] [Completed: Codex-Crank-Rate] Update ADRs 0009 and 0010 and the backlog so the completing cranker's reward scales with the number of eligible operations performed during rollover.

- [x] [Completed: Codex-ADR10-Progress] Update the ADR 0010 task list with verified funding and rollover progress and remaining settlement work.

### ADR 0010 implementation scope

**Pre-mainnet rollout.** No pools have been deployed on mainnet. Initialize fresh pools with the new layout and regenerate development fixtures. ADR 0010 requires no account migration, legacy rollover recovery or backward-compatible decoders.

- [x] [Completed: Codex-ADR10-Team] Integrate the remaining ADR 0010 rollover work across the program, planner, callers and verification. Track each requirement below and leave unverified items open.

**Implementation status on 2026-12-28.** The [program](programs/comfi/src/rollover.rs) freezes cycle N, checks all due withdrawals together and settles them before [governance actions](programs/comfi/adrs/0010-governance.md). The [settlement phases](programs/comfi/src/settlement.rs) reserve the full affordable rebate before member updates, verify the operation count and pay only the completing cranker. The rate and cap default to zero.

| Area | Verification |
| --- | --- |
| [Withdrawals and rebates](scripts/test-rollover-settlement.mjs) | Single and split batches each recorded eight operations, transferred 25 USDC to the recipient and paid the completing nonmember 1.25 USDC. A one-unit shortfall paid no rebate. |
| [Closure and funding](scripts/test-closure-claims.mjs) | Verified 60 + 50 USDC against 100, 110, 111 and 112 USDC, interrupted scans, duplicate approvals, terminal failures without new votes, refunds in both orders and eviction escrow. |
| [Automation](scripts/verify-automation-localnet.mjs) | The lifecycle passed through revocation and voted closure. Provider failure rolled back the action and preserved the cursor across retries. A persistent provider failure can block completion until recovery or a deployment change. |
| [Keeper and console](apps/testing/test/api.test.ts) | A second wallet resumed after uncertain confirmation. Logs distinguish SOL costs, planned units and rebate from confirmed operations and payout. |
| [Clients](apps/web/e2e/governance.spec.ts) | Governance and treasury show settlement, failure reasons and successor votes. Standalone approved withdrawal dispatch is unavailable. Capped spending remains initiator-paid. |

**Release checks.** Independent review approved the changes. Both Rust configurations passed 185 tests each. All 231 workspace tests, type checks, the web build and 39 browser tests passed. Anchor built both configurations. Fresh loopback validators exercised production `roll_cycle` with testing enabled for timing, and the release binary initialized a pool with testing disabled.

#### 1. Build the shared rollover path

Follow [ADR 0010 settlement order](programs/comfi/adrs/0010-pool-rebate-eligibility.md#settlement-order-at-the-end-of-cycle-n). The program must determine the same outcomes regardless of account order, batch size or cranker.

Keep previously indexed proposals covered when extending rollover to new actions.

- [x] [Completed: Codex-Rollover-Storage] Implement [rollover storage and initialization](programs/comfi/adrs/0010-pool-rebate-eligibility.md#rollover-storage-and-rollout) for fresh pools. Update the Anchor IDL, fixtures, [web decoding](apps/web/src/solana.ts), [closure decoding](apps/shared/closure-claims.ts) and [MCP decoding](extensions/comfi-mcp/src/comfi-client.ts) with layout changes. Verify pool initialization, inventory discovery and closure claims on a fresh localnet deployment.
- [x] [Completed: Codex-Rollover-Phases] Add bounded, resumable phases in [pool.rs](programs/comfi/src/pool.rs) and [lib.rs](programs/comfi/src/lib.rs). Track outstanding work on-chain from proposal creation through completion, including automation proposals and manual transitions. Use the frozen ending cycle, electorate and cutoff across all phases. Store progress and outcomes so callers can distinguish pending, blocked and completed work. Validate expected accounts and reject omissions, substitutions, duplicates and premature completion. Test more due proposals than fit in a transaction, multiple missed cycles, interrupted batches and competing crankers.
- [x] [Completed: Codex-Benefit-Overflow] Reject benefit accrual that exceeds u64 instead of truncating it during member synchronization. Verify overflow and fractional accrual without changing the settlement policy.
- [x] [Completed: Codex-Benefit-Batches] Add a Rust regression for approved member and automation expenses across split member batches. Verify equal shares for the funded requester and a departing nonvoter, fractional carry, exited claim weight and exclusion of a newly funded member.
- [x] [Completed: Codex-Rebate-Basis] Share the ending-cycle expense calculation between approved payments and planned rebate accounting. Verify affordable and unpaid rebate effects on split-batch departure weights and closure refunds, including zero funded members and fractional carry. Leave payout and reservation disabled.
- [x] [Completed: Codex-ADR10-Team] Preserve cycle N's funded membership and benefit accounting through completion. Charge actual approved payments and the paid rebate equally to all members funded in N, including funded requesters and departing members. Exclude members first funded in N+1. Test membership changes, zero funded members, rounding and closure refunds. Keep voter counts separate. Verify the planned rebate is included before departure weights are fixed.
  - Member benefit synchronization and proposal processing now use the same ending cycle. A regression covers a funded departure and a member who first funds at rollover, including during a multi-cycle test advance.
- [x] [Completed: Codex-Withdrawal-Scan] Automatically revisit indexed executable member and automation withdrawals before rollover member processing and automatic closure. Persist a bounded, deduplicated funding check against frozen balances, track delayed approvals separately and verify coverage on localnet. Keep settlement and voted closure gating open until payment and failure handling are wired.
- [x] [Completed: Codex-Withdrawal-Funding] Compute and persist the complete, deduplicated total of due member and automation withdrawals before the first transfer. Protect reserves and give withdrawals priority over the optional rebate. Reserve the full total across batches if affordable. Otherwise fail all due withdrawals, pay none of them, accrue no withdrawal benefit and continue rollover. Test 60 + 50 USDC against 100, 110 and 112 USDC using the [ADR 0010 example](programs/comfi/adrs/0010-pool-rebate-eligibility.md#example), reordered batches and concurrent submissions.
- [x] [Completed: Codex-Reopening] Record verified failures on-chain. Automatically open one fresh proposal per failed payment on identical terms in N+1, including every failure from a shortfall. Use new IDs, zero votes, fresh receipts and a new window starting in N+1. Check [proposal_window](programs/comfi/src/pool.rs#L862) to avoid starting in N+2. Preserve history and prevent replay or duplicate replacements. Test repeated failures, invalid destinations, revoked automation authority, fresh approval and interrupted retries. Missing accounts and uncertain submissions cannot manufacture failures. Handle unrelated provider call failures separately.

#### 2. Execute due work before completing the cycle

- [x] [Completed: Codex-ADR10-Team] Specify requester checks and effective dates for limits and configuration. Finalize due votes using the ending electorate, threshold or deadline rules and installation-specific checks. Execute only after both cycle delay and timelock. Share validated action logic with permitted standalone calls without relaxing external cycle guards. Cover member and automation limits, pending configuration, admission, eviction and closure. Verify manual execution cannot replay at rollover.
- [x] [Completed: Codex-Atomic-Rollover] Route one-time member and automation payments exclusively through `roll_cycle`. Bind the approved proposal to the pending request, pool, requester, mint, vault, exact recipient and amount. Recheck eligibility, installation and deployment, available capital and protected balances. Atomically transfer the full amount, update benefit accounting, mark the request spent and proposal executed. Reject approved requests in `spend` and `spend_automation` even when bundled with rollover. Keep capped spending discretionary and initiator-paid. Test duplicate approvals, wrong destinations, rollback, delayed eligibility and zero rebate.
- [x] [Completed: Codex-ADR10-Team] Handle approved install, configure, invoke and uninstall actions through [automation.rs](programs/comfi/src/automation.rs). Preserve deployment, generation, revision, spec, expiry, account and signer checks. Test stale approvals and provider failures. Provider jobs, internal keeper selection and provider-funded rewards stay outside pool rollover.
- [x] [Completed: Codex-ADR10-Team] Require every due payment to succeed or fail before automatic or voted closure, including when close is submitted separately. Snapshot post-settlement balances and benefits. Record unpaid outcomes without opening successor votes if no new cycle starts. Support bounded closure tallies. Define the completion record for closure entered outside rollover so a previously paid cycle cannot pay again. Preserve vault snapshots, escrow, exited claims and individual refunds. Test recovery after a partial tally. Terminal processing must never reopen the pool, advance another cycle or duplicate a reward.

#### 3. Pay the completing cranker

Verify completion and accounting before paying the rebate. Pay `min(cycle cap, rate per operation × completed operations)` once at completion.

- [x] [Completed: Codex-Pool-Funding] Finalize ADR 0010 operational funding, including protected balances, withdrawal priority and the rebate basis for departures and closure. Add a shared, tested funding calculation for clients.

Follow the [funding and claim order](programs/comfi/adrs/0010-pool-rebate-eligibility.md#operational-funding). Verify that departures and closure use the reserved rebate, that the actual count matches the plan and that claims remain inaccessible until completion. Test paid and unpaid completion across batches against the [shared estimate](apps/shared/rollover-funding.ts).

- [x] [Completed: Codex-Crank-Settings] Add a governance-set USDC rate per operation and cycle cap, both defaulting to zero. Snapshot both for the ending cycle. Calculate in atomic units with checked, widened arithmetic. Test zero settings, cap boundaries, large totals and rate changes during rollover.
- [x] [Completed: Codex-Rollover-Counts] Persist committed operation counts for the current production rollover path across member batches, including cycle completion and proposal transitions. Test batch independence, retries and capped gross estimates. Leave payouts disabled.
- [x] [Completed: Codex-ADR10-Team] Count [eligible operations](programs/comfi/adrs/0010-pool-rebate-eligibility.md#counting-completed-operations) on-chain as each batch commits. Count each cycle, member update, proposal finalization, approved execution and closure tally entry once. Exclude failed payments, automatic reproposals, retries and standalone actions. Verify identical counts and payouts across batch sizes and cranker changes. Test the 6 and 8 operation examples and a capped payout.
- [x] [Completed: Codex-ADR10-Team] Freeze remaining mandatory work and reserve the full affordable rebate before staging departure and closure claims. Verify committed counts and exhausted cursors before publishing claims. Settle the calculated USDC rebate in `roll_cycle` only if the full amount remains available after approved withdrawals. Pay the completing cranker's verified account at most once per pool and ending cycle. Record a pool expense and protect surplus, eviction escrow, refunds and closure claims. Test multiple batches, competing crankers, retries, insufficient funds, automatic closure and unpaid completion without a later claim.

#### 4. Update callers and verify the release

Extend the existing inventory planner as the remaining phase and account contracts are defined. Ship the new planner and clients with the program so disabling manual settlement cannot strand approved withdrawals.

- [x] [Completed: Codex-ADR10-Team] Update [the shared planner and console](apps/testing/src/backend/localnet.ts) and [pool keeper](scripts/crank-keeper.mjs). Build each phase's accounts within transaction size and compute limits, including token, proposal, installation and closure accounts. Refresh state after each batch. Reconcile uncertain signatures against on-chain progress before retry. Extend SOL balance logs with SOL payer, rent, completed operation count, rate, cap, estimated rebate and confirmed USDC payout. Test resumption by a different wallet in [api.test.ts](apps/testing/test/api.test.ts).
- [x] [Completed: Codex-ADR10-Team] Update web governance, treasury, membership, development tools, Copilot and MCP actions. Remove manual approved-payment dispatch at both UI and builder levels. Retain capped spend controls. Show request fees, earliest eligible rollover, failure reason, replacement proposal and reset vote totals, confirmed receipt, and cranker costs separately. Preview the operation count, rate, cap and estimated rebate alongside the actual payout. Test wallet and action links, stale snapshots and all rollover phases. Update the root and program READMEs and [provider guide](skills/comfi-automation/SKILL.md).
- [x] [Completed: Codex-ADR10-Team] Verify on localnet with distinct requester, voter, recipient and nonmember cranker wallets. Exercise production `roll_cycle` across batches, alongside [automation](scripts/verify-automation-localnet.mjs) and [closure](scripts/test-closure-claims.mjs) scenarios. Assert no early payment, no second withdrawer signature, exact recipient balance change, at most one rebate, no pool SOL debit and no new cranker rights. Check standalone and bundled calls, votes, requests, proposals and capped spends never earn a rebate. Compare results across batch sizes and retries. Verify collective failure and new votes in a continuing pool, then repeat with closure and check the final claim amounts. Run Rust, Anchor, workspace, type and web E2E checks before release.

## Wallets and onboarding

Follow [ADR 0008](programs/comfi/adrs/0008-wallet-funding-and-onboarding.md) for member transactions.

- [x] [Completed: Codex-Wallet] Record an ADR and update the backlog for bring-your-own-wallet signing, sponsored pool onboarding, removal of delegated transaction authority and personal USDC-to-SOL swaps.
- [x] [Completed: Codex-External-Wallet] Support external Solana wallets throughout joining, contributing and signing member actions. Verify users can complete each flow without importing keys or creating a ComFi wallet.
- [x] [Completed: Codex-Enrollment] Implement pool-sponsored enrollment with a separate fee and account creation payer. Enforce eligibility, slot limits and approved costs on-chain. Test a zero-SOL join, duplicate claims, exhausted capacity and missing member consent.
- [x] [Completed: Codex-Retirement] Retire routine sponsored actions across the program, sponsor API, clients and testing console. Mark existing devnet contracts obsolete without migration or backwards compatibility, retain enrollment support and verify ordinary actions need no sponsor quote or pool reimbursement.
- [x] [Completed: Codex-Reserve] Estimate fees and account creation costs before signing. Offer optional, capped percentage-based USDC-to-SOL top-ups from personal funds. Show the full debit and minimum SOL received. Preserve the requested contribution.
- [x] [Completed: Subagent-Reserve-Cleanup] Remove the reserve quote and swap flow from pool transactions. Keep fee and account creation estimates, show the SOL shortfall and support cancellation and recheck. Test sufficient, low and zero SOL, wallet changes and retry after funding with the full contribution preserved and no swap call.
- [x] [Completed: Antigravity] Simplify sponsored enrollment to a one-time member-to-pool association paying a small USDC reward from a dedicated USDC budget while the joining member fronts SOL fees and account setup. Retire pool SOL enrollment budgets and separate fee payers. Preserve admission rules and member signatures. Verify wallet-funded joins, invitations, zero-SOL rejection, cross-pool duplicate rejection and exhausted slots.
- [ ] [Claimed: Subagent-Wallet-Swap | Deadline: 2026-12-21T23:33:00Z] Add standalone USDC ↔ native SOL swaps to the ComFi browser wallet. Select and document a provider and supported networks. Test both directions without a pool, quote validation, no route, insufficient SOL, rejection, expiry and ambiguous confirmation. Verify no duplicate swap or automatic pool action.

## Pool automations

Keep the [pool interface](programs/comfi/adrs/0007-pool-service-automations.md) limited to governance, installation, spending authorization and settlement. Providers decide when to request payment and how to fulfil a purchase.

- [x] [Completed: Codex-Cycle] Let an active automation use a member-style USDC spender limit and withdrawal requests against the shared pool treasury without voting rights.
- [x] [Completed: Antigravity] Move the reference booking and receipt providers to instance-owned USDC accounts. Request funds through the instance authority and verify funded-member settlement. Test cap exhaustion, wrong destinations and revoked grants. Keep merchant payments distinct from instance funding.
- [x] [Completed: Antigravity] Remove the pool automation SOL vault, policies, governance actions, pull instructions and settlement accounts from the program and IDL. Update layouts, decoders and fixtures together. Preserve lifecycle checks, cycle limits, revocation and closure. Verify installation without a SOL allowance.
- [x] [Completed: Antigravity] Add permissionless execution to the funded reference automations. Validate deadlines, evidence, beneficiaries and stable event IDs. Commit fulfillment records, USDC payouts and optional caller rewards atomically. Test early, duplicate, concurrent, forged and underfunded calls and payout rollback.
- [x] [Completed: Antigravity] Build a provider keeper that discovers due work, pays SOL from its own wallet, monitors USDC funding and alerts on missed deadlines. Reconcile uncertain submissions before retry. Verify recovery after downtime and completion by an independent cranker.
- [x] [Completed: Antigravity] Update automation adapters, governance previews, console, provider skill and guides for USDC funding and public cranks. Remove SOL allowance controls. Show cap, settled funds, caller costs, rewards and execution status separately.
- [x] [Completed: Antigravity] Verify both reference services end to end on localnet with distinct member, provider and third-party wallets. Exercise funding, competing keepers, retries, deployment changes, uninstall and closure. Verify no pool SOL debit and no second pool withdrawal during execution.
- [x] [Completed: Subagent-ADR-Docs] Update ADRs 0007, 0008, and 0009 (and `skills/comfi-automation/SKILL.md`) to specify that automations decide their registered keeper internally (dedicated keeper or open crankers) while ComFi stays keeper-agnostic, and refresh stale Implementation References noting retired SOL vaults, lamport reimbursements, and old enrollment paths.
- [ ] [Claimed: Subagent-Ref-Keeper | Deadline: 2026-12-21T22:28:11Z] Let reference automations (`programs/reference-automations`) choose and update an optional internal `registered_keeper` (or leave execution open to any cranker). Enforce the registered keeper check during execution cranks while keeping USDC-only funding, optional internal SOL management, atomic USDC payouts, and caller rewards intact. Test designated-keeper execution, unauthorized caller rejection, keeper rotation, and open-cranker fallback.
- [ ] Update the automation keeper (`scripts/automation-keeper.mjs`), web adapters/UI, and localnet E2E verification (`scripts/verify-automation-localnet.mjs`) to read, display, and respect each automation's internal keeper configuration (registered keeper vs. open crankers).

## Copilot Browser Extension

<a id="5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb"></a>

- [ ] [Claimed: Subagent-Copilot-Panel | Deadline: 2026-12-21T22:38:00Z] Move copilot capabilities to browser extension panel.
- [ ] Define automation capabilities ('propose', 'submit', 'reject') based on user policy.
- [ ] Ensure browser extension gets permission lease from user's actual wallet to act.
- [ ] Record confirmed actions and failures in the audit log.

## Maintenance

- [x] [Completed: Subagent-Localnet-Auth] Align the localnet deployment authority and bootstrap administrator. Verify that a fresh pool initializes without copying keys manually.
- [x] [Completed: Codex-Pool-Scope] Clean up the task list, keep automation scope to the pool interface, and verify per-cycle spending against member limits.

## History

<a id="3-comprehensive-pool-understanding-web-app-appsweb"></a>
<a id="4-member-invitation--webhook-like-onboarding-pipeline-appsweb"></a>

See the [previous task list](https://github.com/siddtheshah/comfi/blob/2068fbca9c06c799e2fedab3c814514ae9c1e551/TASKLIST.md) for completed work and audit references. Track open findings in [ISSUES.md](ISSUES.md).
