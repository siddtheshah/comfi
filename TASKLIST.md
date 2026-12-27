# ComFi task list

## Execution and fees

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

- [ ] [Claimed: Codex-ADR10-Team | Deadline: 2026-12-27T22:30:00Z] Integrate the remaining ADR 0010 rollover work across the program, planner, callers and verification. Track each requirement below and leave unverified items open.

**Status on 2026-12-27.** Rollover settles approved withdrawals before member updates (`bb2ddb3`). Verified failures receive fresh votes when the pool continues (`923a707`). The program counts some operations and pays no rebate yet.

| Remaining work | Current coverage | Next dependency |
| --- | --- | --- |
| [Ending-cycle benefits](#1-build-the-shared-rollover-path) | Withdrawal expenses and member synchronization | Verify the frozen basis across batches, then include reserved rebates before claims. |
| [Governance actions](#2-execute-due-work-before-completing-the-cycle) | Proposal scan and vote resolution | Finish execution checks and define when changes take effect. |
| Automation actions | Automation withdrawals settle | Validate and execute installation lifecycle actions. |
| Closure | Due payments precede member updates | Resolve delayed approvals and stage terminal tallies for both closure paths. |
| [Operation counts](#3-pay-the-completing-cranker) | Committed work on existing paths | Count remaining actions and tallies, then verify the plan at completion. |
| Cranker payout | Frozen rate, cap and funding estimate | Reserve before claims and pay once after verifying all work. |
| [Planner, console and keeper](#4-update-callers-and-verify-the-release) | Inventory and payment cursors | Supply remaining phase accounts and reconcile retries. |
| Clients and docs | Web builder blocks manual settlement | Surface outcomes, successor votes and confirmed payouts. |
| Release verification | Individual localnet scenarios | Run combined paid, unpaid and closing scenarios with distinct wallets. |

- **Funding rules** (`a91ced1`). The [client estimate](apps/shared/rollover-funding.ts) protects reserves, gives withdrawals priority and shows a rebate only when the full amount fits. Tests cover 60 + 50 USDC against 100, 110, 111 and 112 USDC. The [program](programs/comfi/src/rollover.rs) now reserves the full affordable total and retires due approvals on a shortfall. The shared planner follows the confirmed payment cursor until the reserve clears.
- **Rollover storage** (`fcc3b33`). The [program](programs/comfi/src/rollover.rs) requires every new proposal ID in order before member processing. It freezes the ending cycle, funded count, spendable USDC, proposal upper bound and timing across batches. The withdrawal scan adds a Pool flag and a per-request cycle marker. Use fresh accounts and the regenerated IDL.
- **Verified on fresh localnets.** Tests covered missing and duplicate proposals, interrupted discovery, another cranker resuming member processing, capped spending, closure refunds in both orders and eviction escrow. A second cranker resumed a partial scan and counted two approvals of the same 45 USDC request once. The multi-page scan rejected 64 unvoted proposals and retained pending IDs in order. The [funding scenario](scripts/test-closure-claims.mjs) raced crankers at the same cursor, interrupted a shortfall pass and verified 60 + 50 USDC against 100, 110 and 112 USDC. The 111 USDC case verified that an invalid recorded destination fails without benefit while the other payment succeeds. Both Rust configurations passed 173 tests each. All 215 workspace tests and type checks passed.

**Next — Settle due work before completion.** The [proposal scan](programs/comfi/src/rollover.rs#L479) uses the frozen electorate and cutoff, includes installation-governed votes and newly executable withdrawals, and retires terminal IDs. Progress records the phase, retained IDs, blocked and ready counts, and withdrawal affordability. After member processing, [rollover](programs/comfi/src/rollover.rs) records each verified failure and opens a new vote unless the pool closes. A live reserve defers closure and protects the balance from capped spending. Locks defer approvals. Execute the remaining due actions and handle approvals still under timelock at closure.

| Current behavior | Required change |
| --- | --- |
| [Withdrawal settlement](programs/comfi/src/rollover.rs) records spent, failed and superseded states. Standalone spending requires a cap. | Show the recorded failure reason and linked successor in clients. |
| [Cycle guards](programs/comfi/src/pool.rs#L1019) block ordinary operations and voted closure during the scan and member processing. [Closure tallies](programs/comfi/src/pool.rs#L3012) require a closing pool, which ordinary rollover rejects. | Preserve restrictions on conflicting operations throughout rollover and allow terminal accounting without starting another cycle. |
| The [keeper](scripts/crank-keeper.mjs) and console [index new IDs in batches](apps/shared/rollover-inventory.ts) and resume proposal processing from confirmed read and write cursors. Member batches carry only linked members. | Resume from confirmed program state, supply action-specific accounts and report actual USDC settlement and rebate separately. |
| The [web transaction builder](apps/web/src/governance.ts) rejects manual approved spends. The [automation scenario](scripts/verify-automation-localnet.mjs) verifies payment at rollover. | Show the confirmed payment or the failed attempt and its successor vote. |

#### 1. Build the shared rollover path

Follow [ADR 0010 settlement order](programs/comfi/adrs/0010-pool-rebate-eligibility.md#settlement-order-at-the-end-of-cycle-n). The program must determine the same outcomes regardless of account order, batch size or cranker.

Keep previously indexed proposals covered when extending rollover to new actions.

- [x] [Completed: Codex-Rollover-Storage] Implement [rollover storage and initialization](programs/comfi/adrs/0010-pool-rebate-eligibility.md#rollover-storage-and-rollout) for fresh pools. Update the Anchor IDL, fixtures, [web decoding](apps/web/src/solana.ts), [closure decoding](apps/shared/closure-claims.ts) and [MCP decoding](extensions/comfi-mcp/src/comfi-client.ts) with layout changes. Verify pool initialization, inventory discovery and closure claims on a fresh localnet deployment.
- [x] [Completed: Codex-Rollover-Phases] Add bounded, resumable phases in [pool.rs](programs/comfi/src/pool.rs) and [lib.rs](programs/comfi/src/lib.rs). Track outstanding work on-chain from proposal creation through completion, including automation proposals and manual transitions. Use the frozen ending cycle, electorate and cutoff across all phases. Store progress and outcomes so callers can distinguish pending, blocked and completed work. Validate expected accounts and reject omissions, substitutions, duplicates and premature completion. Test more due proposals than fit in a transaction, multiple missed cycles, interrupted batches and competing crankers.
- [x] [Completed: Codex-Benefit-Overflow] Reject benefit accrual that exceeds u64 instead of truncating it during member synchronization. Verify overflow and fractional accrual without changing the settlement policy.
- [x] [Completed: Codex-Benefit-Batches] Add a Rust regression for approved member and automation expenses across split member batches. Verify equal shares for the funded requester and a departing nonvoter, fractional carry, exited claim weight and exclusion of a newly funded member.
- [x] [Completed: Codex-Rebate-Basis] Share the ending-cycle expense calculation between approved payments and planned rebate accounting. Verify affordable and unpaid rebate effects on split-batch departure weights and closure refunds, including zero funded members and fractional carry. Leave payout and reservation disabled.
- [ ] Preserve cycle N's funded membership and benefit accounting through completion. Charge actual approved payments and the paid rebate equally to all members funded in N, including funded requesters and departing members. Exclude members first funded in N+1. Test membership changes, zero funded members, rounding and closure refunds. Keep voter counts separate. Verify the planned rebate is included before departure weights are fixed.
  - Member benefit synchronization and proposal processing now use the same ending cycle. A regression covers a funded departure and a member who first funds at rollover, including during a multi-cycle test advance.
- [x] [Completed: Codex-Withdrawal-Scan] Automatically revisit indexed executable member and automation withdrawals before rollover member processing and automatic closure. Persist a bounded, deduplicated funding check against frozen balances, track delayed approvals separately and verify coverage on localnet. Keep settlement and voted closure gating open until payment and failure handling are wired.
- [x] [Completed: Codex-Withdrawal-Funding] Compute and persist the complete, deduplicated total of due member and automation withdrawals before the first transfer. Protect reserves and give withdrawals priority over the optional rebate. Reserve the full total across batches if affordable. Otherwise fail all due withdrawals, pay none of them, accrue no withdrawal benefit and continue rollover. Test 60 + 50 USDC against 100, 110 and 112 USDC using the [ADR 0010 example](programs/comfi/adrs/0010-pool-rebate-eligibility.md#example), reordered batches and concurrent submissions.
- [x] [Completed: Codex-Reopening] Record verified failures on-chain. Automatically open one fresh proposal per failed payment on identical terms in N+1, including every failure from a shortfall. Use new IDs, zero votes, fresh receipts and a new window starting in N+1. Check [proposal_window](programs/comfi/src/pool.rs#L862) to avoid starting in N+2. Preserve history and prevent replay or duplicate replacements. Test repeated failures, invalid destinations, revoked automation authority, fresh approval and interrupted retries. Missing accounts and uncertain submissions cannot manufacture failures. Handle unrelated provider call failures separately.

#### 2. Execute due work before completing the cycle

- [ ] Specify requester checks and effective dates for limits and configuration. Finalize due votes using the ending electorate, threshold or deadline rules and installation-specific checks. Execute only after both cycle delay and timelock. Share validated action logic with permitted standalone calls without relaxing external cycle guards. Cover member and automation limits, pending configuration, admission, eviction and closure. Verify manual execution cannot replay at rollover.
- [x] [Completed: Codex-Atomic-Rollover] Route one-time member and automation payments exclusively through `roll_cycle`. Bind the approved proposal to the pending request, pool, requester, mint, vault, exact recipient and amount. Recheck eligibility, installation and deployment, available capital and protected balances. Atomically transfer the full amount, update benefit accounting, mark the request spent and proposal executed. Reject approved requests in `spend` and `spend_automation` even when bundled with rollover. Keep capped spending discretionary and initiator-paid. Test duplicate approvals, wrong destinations, rollback, delayed eligibility and zero rebate.
- [ ] Handle approved install, configure, invoke and uninstall actions through [automation.rs](programs/comfi/src/automation.rs). Preserve deployment, generation, revision, spec, expiry, account and signer checks. Test stale approvals and provider failures. Provider jobs, internal keeper selection and provider-funded rewards stay outside pool rollover.
- [ ] Require every due payment to succeed or fail before automatic or voted closure, including when close is submitted separately. Snapshot post-settlement balances and benefits. Record unpaid outcomes without opening successor votes if no new cycle starts. Support bounded closure tallies. Define the completion record for closure entered outside rollover so a previously paid cycle cannot pay again. Preserve vault snapshots, escrow, exited claims and individual refunds. Test recovery after a partial tally. Terminal processing must never reopen the pool, advance another cycle or duplicate a reward.

#### 3. Pay the completing cranker

Keep the rebate disabled until completion and accounting are verified. Pay `min(cycle cap, rate per operation × completed operations)` once at completion.

- [x] [Completed: Codex-Pool-Funding] Finalize ADR 0010 operational funding, including protected balances, withdrawal priority and the rebate basis for departures and closure. Add a shared, tested funding calculation for clients.

Follow the [funding and claim order](programs/comfi/adrs/0010-pool-rebate-eligibility.md#operational-funding). Verify that departures and closure use the reserved rebate, that the actual count matches the plan and that claims remain inaccessible until completion. Test paid and unpaid completion across batches against the [shared estimate](apps/shared/rollover-funding.ts).

- [x] [Completed: Codex-Crank-Settings] Add a governance-set USDC rate per operation and cycle cap, both defaulting to zero. Snapshot both for the ending cycle. Calculate in atomic units with checked, widened arithmetic. Test zero settings, cap boundaries, large totals and rate changes during rollover.
- [x] [Completed: Codex-Rollover-Counts] Persist committed operation counts for the current production rollover path across member batches, including cycle completion and proposal transitions. Test batch independence, retries and capped gross estimates. Leave payouts disabled.
- [ ] Count [eligible operations](programs/comfi/adrs/0010-pool-rebate-eligibility.md#counting-completed-operations) on-chain as each batch commits. Count each cycle, member update, proposal finalization, approved execution and closure tally entry once. Exclude failed payments, automatic reproposals, retries and standalone actions. Verify identical counts and payouts across batch sizes and cranker changes. Test the 6 and 8 operation examples and a capped payout.
- [ ] Freeze remaining mandatory work and reserve the full affordable rebate before staging departure and closure claims. Verify committed counts and exhausted cursors before publishing claims. Settle the calculated USDC rebate in `roll_cycle` only if the full amount remains available after approved withdrawals. Pay the completing cranker's verified account at most once per pool and ending cycle. Record a pool expense and protect surplus, eviction escrow, refunds and closure claims. Test multiple batches, competing crankers, retries, insufficient funds, automatic closure and unpaid completion without a later claim.

#### 4. Update callers and verify the release

Extend the existing inventory planner as the remaining phase and account contracts are defined. Ship the new planner and clients with the program so disabling manual settlement cannot strand approved withdrawals.

- [ ] Update [the shared planner and console](apps/testing/src/backend/localnet.ts) and [pool keeper](scripts/crank-keeper.mjs). Build each phase's accounts within transaction size and compute limits, including token, proposal, installation and closure accounts. Refresh state after each batch. Reconcile uncertain signatures against on-chain progress before retry. Extend SOL balance logs with SOL payer, rent, completed operation count, rate, cap, estimated rebate and confirmed USDC payout. Test resumption by a different wallet in [api.test.ts](apps/testing/test/api.test.ts).
- [ ] Update web governance, treasury, membership, development tools, Copilot and MCP actions. Remove manual approved-payment dispatch at both UI and builder levels. Retain capped spend controls. Show request fees, earliest eligible rollover, failure reason, replacement proposal and reset vote totals, confirmed receipt, and cranker costs separately. Preview the operation count, rate, cap and estimated rebate alongside the actual payout. Test wallet and action links, stale snapshots and all rollover phases. Update the root and program READMEs and [provider guide](skills/comfi-automation/SKILL.md).
- [ ] Verify on localnet with distinct requester, voter, recipient and nonmember cranker wallets. Exercise production `roll_cycle` across batches, alongside [automation](scripts/verify-automation-localnet.mjs) and [closure](scripts/test-closure-claims.mjs) scenarios. Assert no early payment, no second withdrawer signature, exact recipient balance change, at most one rebate, no pool SOL debit and no new cranker rights. Check standalone and bundled calls, votes, requests, proposals and capped spends never earn a rebate. Compare results across batch sizes and retries. Verify collective failure and new votes in a continuing pool, then repeat with closure and check the final claim amounts. Run Rust, Anchor, workspace, type and web E2E checks before release.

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
