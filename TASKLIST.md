# ComFi task list

**Deployment scope.** Start with fresh deployments. The old devnet contracts are abandoned and there is no production deployment. No migration, balance recovery or in-place upgrade is planned. This removes the retained-deployment dependency from the backlog. It does not establish zero historical balances or authorize reusing an old deployment.

Claim one unchecked item using the [task protocol](skills/comfi-task-management/SKILL.md). Dependencies are listed by ID. The [previous task list](https://github.com/siddtheshah/comfi/blob/02d9aad79127f4a0b8f689d28c81f5a95ab11728/TASKLIST.md) preserves completed work and earlier claims.

## 1. Auto-closure when quorum fails

Anyone with positive unrealized benefit in the pool can nominate closure, even if they are no longer active, funded or eligible to vote. One nomination is enough to open the ballot. Silence allows closure. A small minority can stop it. The previous [ADR 0011 ballot](programs/comfi/adrs/0011-rollover-liveness.md#independent-closure-vote-shared-settlement-lock) requires affirmative votes, and [ADR 0013](programs/comfi/adrs/0013-closure-objections.md) specifies its replacement.

- [x] [Completed: Codex-Closure] **C1 — Specify nomination and objection rules.** Cover locked, underfunded, stalled and unreachable-quorum pools. Define how to measure unrealized benefit from committed pool records, including accrued benefits, surplus and prior settlements. Specify separately who may object, the small fraction needed to block, rounding for tiny pools and a bounded objection window. The original frozen denominator is superseded by the per-cycle amendment in V3. Specify how existing automatic triggers handle zero members or no possible next nominator without allowing consecutive nominations by the same person.
- [x] [Completed: Codex-Closure] **C2 — Implement the ballot on chain** (after C1). Verify the nominator’s authority over their own pool record and check unrealized benefit at nomination independently of voting eligibility. Allow one active closure vote per pool across all paths, independent of rollover and ordinary quorum. Record the last nominator across cycles. After a blocked vote, A cannot nominate again until B nominates. Count each eligible objection once under the original ballot rules (see V3 for the proposed revision). At expiry anyone can finalize. Below the threshold, queue closure exactly once. At or above it, leave the pool open unless another automatic trigger applies.
- [x] [Completed: Codex-C3] **C3 — Preserve fair settlement** (after C2). Use the [fair closure algorithm](programs/comfi/adrs/0001-fair-closure-algorithm.md) and existing rollover handoff, bounded recovery, notice and liability reconciliation. Test nomination by an inactive nonvoter with positive unrealized benefit, the zero-benefit boundary, an attempt to use another person’s record, zero turnout, one remaining member, no eligible voters, threshold boundaries, concurrent nominations, A/A and A/B/A, duplicate objections, late finalization and a stalled rollover. Verify accepted payments, rebates, escrow and refunds in both claim orders.
- [x] [Completed: Codex-C4] **C4 — Expose and verify closure** (after C3). Update the IDL, clients, console and app. Show the wallet’s unrealized benefit and nomination eligibility separately from objection rights. Show who nominated, objections needed and received, deadline, outcome, next nomination eligibility and refund progress. Exercise blocked and unopposed closure through localnet, including permissionless finalization.

## 2. ComFi browser wallet

Keep wallet spending separate from pool actions. A low SOL balance during joining or depositing must still prompt funding and recheck under [ADR 0012](programs/comfi/adrs/0012-wallet-onboarding.md).

- [ ] [Claimed: Codex-Custody | Deadline: 2027-01-02T18:53:00Z] **W1 — Secure browser custody.** Review creation, encrypted local storage, unlock, idle lock, explicit signing, backup and recovery. Document browser and extension threats. Test wrong credentials, tampered backups, concurrent tabs and session expiry. Verify secrets never reach profiles, logs, analytics or agents.
- [ ] **W2 — Send and receive SOL and USDC** (after W1). Show the network, receive address, QR code, balances and confirmed history. Preview recipient, mint, amount, fees and token account creation before signing. Verify inbound and outbound transfers on localnet, invalid addresses, insufficient funds, cancellation and uncertain confirmation without duplicate sends.
- [ ] **W3 — Add standalone USDC ↔ native SOL swaps** (after W1). Document provider and supported networks. Verify routes, mints, fees, slippage, minimum received and expiry before signing. Test both directions without a pool, no route, insufficient SOL, rejection and ambiguous confirmation. Reconcile before retry.
- [ ] **W4 — Automate periodic rebalancing** (after W3). Let users opt in, set a target SOL reserve, tolerance band, cadence, fee and slippage limits, per-trade and cumulative caps, and pause or revoke authorization. Buy SOL below the band and sell excess above it. Preserve fee reserves. Define how scheduled signing works without storing an unlocked key. Show missed runs and reasons. Test locked or closed browsers, offline recovery, duplicate tabs, stale quotes, exhausted limits and revocation. Never replay missed trades blindly.

## 3. Onboarding validation

- [ ] **O1 — Verify a fresh user from creation to membership.** On an isolated localnet validator with the testing UserAccount program, start with an empty browser. Create a ComFi wallet and profile in the app, verify the link on chain and confirm joining fails while unfunded. Inject SOL and test USDC from a separate fixture wallet into that same address. Recheck, sign the join in the app and verify membership, deposit, wallet and vault deltas on chain after reload. Repeat after interrupted confirmation and rule out a second wallet, profile, deposit or membership. Document a reproducible command.
- [ ] **O2 — Prepare production profile authorization.** Resolve the [testing-only UserAccount restriction](programs/comfi/adrs/0012-verification.md#profile-scope) before production onboarding. Specify and verify real WebAuthn registration, origin and challenge checks, wallet consent, recovery and replay protection in a release build. Keep test authenticators isolated. O1 can proceed independently.

## 4. Cycle rollover reports

- [ ] **R1 — Reconstruct a rollover from chain data.** Key reports by network, pool and ending cycle. Map committed accounts, events and transaction signatures to opening and closing balances, contributions, approved and paid withdrawals, outstanding liabilities, proposal outcomes, automation spending, departures, refunds and cranker rebates. Separate SOL fees from USDC. Deduplicate retries and identify missing history, partial settlement and recovery explicitly.
- [ ] **R2 — Generate reports in the app** (after R1). Let users select a pool and cycle, inspect the reconciliation and follow evidence to chain records. Verify from a fresh browser without local history against localnet fixtures for single and multi-batch settlement, shortfalls, isolated provider failure, unpaid rebates and closure. Show discrepancies and unavailable data instead of assuming zero.

<a id="copilot-browser-extension"></a>
<a id="5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb"></a>

## 5. ComFi CLI for agents

The CLI replaces the planned Copilot browser extension. Move policy, authorization and audit work to the CLI. Keep ordinary wallet and governance actions available in the app.

- [ ] **A1 — Publish a usable ComFi CLI.** Reuse shared clients where appropriate. Document installation, network selection, pool inspection, proposal creation and voting. Provide structured output, dry runs, explicit errors and signature-based confirmation. Verify read-only use and wallet-approved writes on localnet.
- [ ] **A2 — Remove frontend AI features** (after A1). Replace Copilot panels, recommendations, AI setup and bridge downloads with a link to the CLI guide. Remove unused dependencies and stale extension instructions. Update [web findings](apps/web/ISSUES.md), tests and navigation. Preserve access to historical audit records and verify manual workflows without an AI provider.
- [ ] **A3 — Bound agent permissions and audit actions** (after A1). Require wallet-granted, expiring and revocable permissions scoped to pool and action. Separate drafting, submitting proposals and voting. Reject unauthorized, expired and replayed actions. Log policy decisions, rejections, failures and confirmed signatures separately. Reconcile unknown outcomes before resubmission.
- [ ] **A4 — Add governance presets** (after A3). Ship editable examples for proposing and voting with explicit thresholds, allowed proposal types, spending limits and abstention or human review when evidence is missing. Preview and explain decisions. Test conflicting rules, malformed input and attempts to exceed wallet permissions.
- [ ] **A5 — Demonstrate a spending-only AI automation** (after A3). Provide a runnable localnet example using an [automation installation](programs/comfi/adrs/0007-pool-service-automations.md) with a pool-approved USDC budget. Demonstrate a purchase and receipt. Prove on chain that the agent cannot vote, exceed the budget, double-spend or spend after revocation. Keep its authority separate from any voting agent.

## 6. Outstanding automation and fund safety work

- [ ] **K1 — Support optional registered keepers.** Let each reference automation select, rotate or clear its own keeper. Enforce the designated caller or allow open cranking when unset. Test unauthorized execution, rotation and open fallback while preserving atomic USDC payouts and caller rewards. Keep the pool keeper-agnostic.
- [ ] **K2 — Integrate keeper selection** (after K1). Update the keeper script, web adapters, UI and localnet verification to discover, display and respect each installation's current keeper policy.
- [ ] **F2 — Explain payment control to agent voters** (after A4). Apply the [accepted payment policy](ISSUES.md#f2--withdrawal-destination-and-beneficiary-may-diverge) in CLI previews and presets. Show the exact token account, mint and current controller. Explain that authority can change after approval. Test third-party destinations, authority changes and wrong mints without redirecting accepted payments.

<a id="adr-0012-implementation-scope"></a>
<a id="3-comprehensive-pool-understanding-web-app-appsweb"></a>
<a id="4-member-invitation--webhook-like-onboarding-pipeline-appsweb"></a>

## Completed work and evidence

[ADR 0011 verification](programs/comfi/adrs/0011-verification.md) covers the rollover and closure changes following ADR 0010. [ADR 0012 verification](programs/comfi/adrs/0012-verification.md) covers wallet parity, retirement of enrollment rewards, settlement and provider failure isolation.

[Fund safety findings](ISSUES.md) F1, F3 and F4 were fixed in the tested layout. F1's retained-ledger caveat only applies if an old deployment is reconsidered. F2 is an accepted residual risk. An unusable withdrawal destination remains reserved under ADR 0011.

- [x] [Completed: Codex-Backlog] Refresh TASKLIST for fresh deployments, outstanding findings, closure nominations, wallet, onboarding, rollover reports and the agent CLI.

- [x] [Completed: Codex-Closure] Clarify that anyone with unrealized benefit can nominate closure.

## 7. Proposal voting

- [x] [Completed: Codex-Voting] **V1 — Document per-cycle funded voting, standing choices, turnout and approval in an ADR, including current behavior and rationale.**

- [x] [Completed: Codex-Voting] **V2 — Specify that vote intent survives a funding lapse in ADR 0014.**

- [x] [Completed: Codex-Voting] **V3 — Amend ADR 0013 to apply ADR 0014 per-cycle voting to closure and align the documentation.**

- [x] [Completed: Codex-VTC] **V4 — Implement on-chain standing choices and per-cycle VTC for ordinary proposals and closure under ADR 0014 and ADR 0013.**

- [x] [Completed: Codex-V5] **V5 — Fail impossible multi-cycle proposals early under ADR 0014 and strengthen voting tests and validation workflows.**
