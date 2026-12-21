# ComFi Task List: Governance Upgrades, Testing App, Web App, Wallet, Invites, and AI Copilot

## 1. Pool Governance Upgrades & Testing App Integration (`apps/testing`)
- [x] Update `types.ts` in `@comfi/testing` to reflect new pool state (`isClosing`, `isLocked`, `admissionMode`, `fundedMemberCount`, `votingMemberCount`, `minQuorumMembers`, `minQuorumBps`, `autoCloseCyclesThreshold`, `totalConferredCapital`, `totalNonConferredCapital`, `totalEscrowedSurplus`), member state (`status`, `surplusAmount`, `claimableSurplusEscrow`, `lineageDepth`, `vouchedBy`, `isMaturedVoter`), and proposal actions (`ClosePool`, `EvictMember`, `AdmitMember`).
- [x] Expand `getSystemStatus()` in `apps/testing/src/backend/localnet.ts` to decode updated Pool, Member, and Proposal accounts with complete governance fields.
- [x] Implement new proposal creation variants in `executeAction('create_proposal')`:
  - [x] `ClosePool` proposal creation
  - [x] `EvictMember` proposal creation (with target member PDA)
  - [x] `AdmitMember` proposal creation (with candidate wallet and inviter member vouch)
- [x] Implement new proposal execution and member lifecycle actions in `executeAction()`:
  - [x] `execute_close_pool` (initiates pool closure, snapshots vault and capital)
  - [x] `execute_evict_member` (unlinks member from list, refunds or escrows surplus)
  - [x] `execute_admit_member` (allocates and initializes candidate Member account via SystemProgram CPI)
  - [x] `claim_closure_refund` (claims member's pro-rata surplus after pool closure)
  - [x] `claim_eviction_refund` (claims escrowed surplus for evicted members)
  - [x] `leave_pool` (stages departure or exits immediately if unfunded)
  - [x] `set_paused` (toggles member rollover pause flag)
- [x] Add unit tests in `apps/testing/test/api.test.ts` for all new governance actions, parameter validation, and escalation on invalid arguments.
- [x] Update testing UI (`apps/testing/src/App.tsx`) with controls for creating, voting on, and executing eviction, admission, and closure proposals.

## 2. Multi-Network Browser Wallet Integration (`apps/web`)
- [x] Research and integrate browser wallet support for localnet (`http://127.0.0.1:8899`), devnet, and testnet:
  - [x] [Completed: Codex-Phantom] Support Phantom wallet (`window.solana`) with network switching guidance (Settings -> Developer Settings -> Change Network).
  - [x] [Completed: Subagent-Backpack-Wallet] Support Backpack wallet (`window.backpack`) with native custom RPC configuration.
  - [x] [Completed: Subagent-Web-Wallet] Implement built-in ComFi In-Browser Web Wallet (persistent browser keypair with 1-click generation, import/export, address copy, SOL/USDC balance display, and localnet/devnet airdrop faucet).
- [x] [Completed: Codex-Networks] Add interactive network switcher in the web app navbar (`Localnet`, `Devnet`, `Testnet`) with connection health indicator and dynamic RPC configuration.
- [x] Enable wallet provider selector allowing seamless toggle between In-Browser Web Wallet, Phantom, and Backpack.

## 3. Comprehensive Pool Understanding Web App (`apps/web`)
- [x] [Completed: Codex-Pool-Cleanup] Remove default demo pools from the web app and show only pools from the selected network.
- [x] [Completed: Codex-Pool-Metrics] Enhance on-chain decoding in `apps/web/src/solana.ts` for complete pool metrics:
  - [x] Decode financial accounting: vault balance, total conferred capital, total non-conferred capital, surplus, escrowed surplus.
  - [x] Decode quorum health: participation rates, lock status (`isLocked`), consecutive locked cycles, auto-close thresholds, and warning alerts.
  - [x] Decode admission mode (`InviteVouched` vs `Open`) and voting maturation cycle rules.
- [x] [Completed: Codex-Web-Governance] Implement Comprehensive Governance & Proposals View:
  - [x] Proposals list with real-time lifecycle status badges (`Queued`, `Open`, `Executable`, `Executed`, `Rejected`).
  - [x] Support all 6 proposal types: `SetSpenderLimit`, `ApproveWithdrawal`, `ConfigurationModification`, `ClosePool`, `EvictMember`, `AdmitMember`.
  - [x] Interactive Voting modal with voting power breakdown (funded status, streak, voter maturation).
  - [x] 1-Click Proposal Execution for eligible proposals meeting threshold or deadline requirements.
  - [x] "Create Proposal" dialog supporting all proposal types.
- [x] [Completed: Subagent-Membership] Implement Membership & History View:
  - [x] Member directory showing roles, status (`Active`, `Leaving`, `Exited`, `Evicted`), streak, funded status, and pause status.
  - [x] Vouch lineage visualizer showing invitation depth and vouched-by chain.
  - [x] Member actions: Leave Pool, Claim Closure Refund, Claim Eviction Refund, Pause/Unpause Rollover.
  - [x] Show votes and submitted proposals in member audit history.
  - [x] Add deposit events to member audit history.
  - [x] Add member deposits and a direct-join action for open-admission pools.
- [x] [Completed: Subagent-Treasury] Implement Spends & Treasury View:
  - [x] Active cycle limits and spender authorizations.
  - [x] Pending withdrawal requests with justification and recipient details.
  - [x] Historical spend distributions and direct member benefit attribution.

## 4. Member Invitation & Webhook-Like Onboarding Pipeline (`apps/web`)
- [x] [Completed: Subagent-Member-Invitation] Implement "Create Pool" modal with admission mode selection (`InviteVouched` or `Open`), member obligation, cycle duration, and quorum parameters.
- [x] [Completed: Codex-Invitations] Implement "Invite Members" workflow:
  - [x] Generate invitation payload and sharable link/email message containing pool address and inviter identity.
  - [x] Provide recipient acceptance view where the invitee connects their wallet or submits their wallet address.
  - [x] Implement automated webhook-style listener that detects the recipient's wallet submission and dispatches an `AdmitMember` governance proposal on behalf of the inviter.
  - [x] Connect the notification and tracking card to on-chain invite approval and admission status.

## 5. Browser-Based Delegated AI Pool Assistant (ComFi Copilot) (`apps/web`)
- [x] [Completed: Subagent-ComFi-Copilot] Implement the in-browser ComFi Copilot panel in advisory mode.
- [ ] Provide user-configurable risk & autonomy settings:
  - [x] **Tier 1: Advisory Mode (Low Risk / Zero Autonomy)** - Proactively monitors pool metrics, flags quorum drops, highlights executable proposals, and recommends votes without executing transactions.
  - [ ] **Tier 2: Supervised Automation (Medium Risk / Semi-Autonomous)** - Auto-votes on recurring routine proposals matching user rules, auto-rolls overdue cycles, prompts for approval on large spends, evictions, or config modifications.
  - [ ] **Tier 3: Autonomous Delegation (High Risk / Full Autonomy)** - Automatically cranks cycle rolls, executes passed proposals, and auto-vouches verified invited candidate addresses via the webhook pipeline.
- [ ] Enable granular capability toggles for on-chain actions:
  - [ ] Auto-roll cycle when deadline passes
  - [ ] Auto-execute passed proposals
  - [ ] Auto-vouch invited candidates from webhook responses
  - [ ] Auto-vote YES on vouched candidates in user's lineage
  - [ ] Auto-claim surplus or refund upon pool closure
- [ ] Record confirmed on-chain actions and failures in the Copilot audit log.
- [x] [Completed: Subagent-ComFi-Copilot] Provide a conversational interface for advisory queries about quorum and proposals.
- [ ] Connect supported Copilot commands and manual approvals to wallet signing and confirmed transactions.

## 6. Verification & End-to-End Testing
- [x] Run full workspace unit tests (`npm test`). Verified on November 30, 2026 at `ab31db3` with 141 Node tests and the localnet tool checks passing.
- [x] Run typechecks (`npm run typecheck`) across `@comfi/web`, `@comfi/testing`, and `@comfi/sponsor-api`. Verified on November 30, 2026 at `ab31db3`.
- [x] [Completed: Codex-Localnet] Verify localnet compatibility and document instructions for running localnet tests and browser wallet setup.
- [x] Bring the ComFi SBF stack offsets for `CreateProposal` and `Vote` within the 4,096-byte limit. (Fixed in `9cb336a`.)

## 7. Standalone User Accounts
- [x] [Completed: Codex-UserAccount] Begin standalone UserAccount implementation according to ADRs 0005/0006; add account-creator deployment and single-account workflow scripts with a passkey mock, without pool integration.
- [x] [Completed: Codex-UserAccount-UI] Create a UserAccount from the ComFi UI using a base wallet and browser passcode-protected authenticator; submit and verify an authenticated on-chain profile field update on localnet.
  - Verified 2026-10-13: 121 Node tests, 6 Rust tests, workspace typechecks/build, 27 browser regression tests, and a real localnet browser create/reload/update/backup-restore flow. Isolated deployment verified creation and profile updates, 17 rejected bootstrap cases, 9 rejected update/replay cases, and ordinary-build bootstrap rejection. Independent review: APPROVED. Production WebAuthn and pool authorization remain follow-up work.

### Account integration follow-ups from the initial UI audit
- [x] [Completed: Codex-Pool-Account-Rescue] Integrate the selected wallet/UserAccount with pool deployment and derive membership from on-chain wallet links and Member accounts; account bootstrap alone does not establish pool authorization.
- [x] Correct the browser USDC faucet recipient and error reporting.
- [x] Add a live account-to-pool deployment test with real RPC and wallet signing (`npm run test:e2e:pool-setup`).
- [x] Align the upgrade authority used by localnet deployment scripts with the administrator used to initialize GlobalConfig, then rerun the live account-to-pool test.

## 8. Backend Audit
- [x] [Completed: Codex-Backend-Audit] Audit current ComFi and UserAccount setup on next-release; leave verified findings in ISSUES.md and clear resolved issues.

## 9. Backend Audit Remediation
- [x] [Completed: Codex-Refunds] COMFI-AUD-21: Establish shortfall reachability, unify escrow and ordinary refund priority, and test both claim orders.
  - Current spending and sponsor charges reserve non-conferred capital, including unpaid escrow. No current funded flow was found that creates a deficit. In revision `42e52fb`, automatic closure fixed senior claims before the first ordinary refund snapshotted the vault. Intervening escrow payments could reduce the vault while leaving that original basis intact. This is a legacy accounting shortfall, with no confirmed affected deployment.
  - Both claim types now use the frozen vault-to-senior ratio, capped at face value and rounded down. Settlement retires the full liability. Existing snapshots and previous payments remain unchanged.
- [x] [Completed: Codex-Enrollment] [COMFI-AUD-22](https://github.com/siddtheshah/comfi/blob/31c407f18ad314c37184263f83082a83123f09fe/ISSUES.md#comfi-aud-22--enrollment-accepts-unknown-operations-as-capacity-increases) Validate enrollment requests before pricing or signing and return HTTP 422 for invalid operations.
- [x] [Completed: Codex-Deadlines] [COMFI-AUD-20](https://github.com/siddtheshah/comfi/blob/9b83773a159d98e7be21dbcc6e7e975312de6495/ISSUES.md#comfi-aud-20--oversized-proposal-deadlines-can-disable-governance) Bound proposal deadlines to 1–366 cycles. New proposals use 366 cycles for oversized legacy settings. OnDeadline repairs still wait for those cycles, which can exceed 366 years at the longest cycle duration.
- [x] [Completed: Codex-AUD-19] [COMFI-AUD-19](https://github.com/siddtheshah/comfi/blob/2ea98b2ce97b95abddbc1c63a7f1e468a9940793/ISSUES.md#comfi-aud-19--the-testing-api-delegates-local-signers-to-http-callers): Restrict the signing API to authenticated fixture use on the intended local validator. Enforce a request-origin policy and a body-size limit at the route. Verify that unauthenticated and cross-origin requests are rejected before loading keys or reaching the RPC.
- [x] [Completed: Codex-Issues] Keep only open findings in ISSUES.md and preserve historical task links.
- [x] [Completed: Codex-Duration] COMFI-AUD-18: Bound cycle durations on create and update and recover invalid legacy cycles.
- [x] [Completed: Codex-Vault] COMFI-AUD-15: Accept existing canonical pool vaults and reject mismatched accounts.
- [x] [Completed: Codex-Escrow] COMFI-AUD-17: Verify both payout orders from a real escrowed eviction and document accounting.
- [x] [Completed: Codex-Closure] COMFI-AUD-16: Preserve the first closure basis and reject repeat closure after partial settlement.
- [x] [Completed: Subagent-AUD-04] COMFI-AUD-04: Enforce refund idempotency and reject post-closure eviction
- [x] [Completed: Subagent-AUD-03] COMFI-AUD-03: Attribute authorized withdrawals to group benefit and reserve senior liabilities in closure
- [x] [Completed: Subagent-aud03] COMFI-AUD-03: Share spend benefits across funded members, exempt capped spenders, and reserve escrow once.
- [x] [COMFI-AUD-03](ISSUES.md#comfi-aud-03--junior-closure-refunds-can-still-depend-on-claim-order): Reconcile the closure denominator with outstanding junior claims.
- [x] [Completed: Subagent-AUD-02] COMFI-AUD-02: Settle benefit index during rollover and baseline funded status transitions
- [x] [Completed: Subagent-AUD-01] COMFI-AUD-01: Scale decision denominators and votes by voter funded cycles over proposal lifetime
- [x] [Completed: Codex-AUD-01] COMFI-AUD-01: Use the recorded [ending-cycle electorate](programs/comfi/README.md#proposal-electorate-at-rollover) for rollover and late manual finalization.
- [x] [Completed: Subagent-SEC-10] COMFI-SEC-10: Member departures corrupt or block linked-list rollover
- [x] [Completed: Subagent-AUD-06] COMFI-AUD-06: Evicting a nonvoter incorrectly reduces the eligible electorate
- [x] [Completed: Subagent-AUD-07] COMFI-AUD-07: Singleton global initialization trusts the first arbitrary signer
- [x] [Completed: Subagent-AUD-08] COMFI-AUD-08: Update rollover clients for current account fields and member chunking
- [x] [Completed: Subagent-aud08] COMFI-AUD-08: Align final-chunk proposal selection with the on-chain rollover rules.
- [x] [Completed: Subagent-AUD-14] COMFI-AUD-14: Pre-funding a candidate member PDA blocks admission
- [x] [Completed: Subagent-aud05] COMFI-AUD-05: Enforce voting maturation when the mature electorate is empty.
- [x] [Completed: Subagent-principal] COMFI-SEC-03: Keep previously conferred capital out of senior claims.
- [x] [Completed: Subagent-principal] COMFI-AUD-09: Include partial creator deposits in consumable surplus.
- [x] [Completed: Subagent-aud11] COMFI-AUD-11: Require eligible active membership for sponsored alias changes.
- [x] [Completed: Subagent-aud12] COMFI-AUD-12: Preserve invalid stored wallet keys and surface recovery.
- [x] [Completed: Codex-Sponsor] [COMFI-AUD-10](https://github.com/siddtheshah/comfi/blob/2ea98b2ce97b95abddbc1c63a7f1e468a9940793/ISSUES.md#comfi-aud-10--sponsor-quotes-cannot-currently-be-consumed-by-the-program): Implement the versioned, action-bound on-chain sponsor quote signing and client flow.
- [x] [Completed: Subagent-Balance] COMFI-AUD-13: Filter displayed balances by the deployment USDC mint.
- [x] [Completed: Codex-UA-AUD-01] [UA-AUD-01](https://github.com/siddtheshah/comfi/blob/2ea98b2ce97b95abddbc1c63a7f1e468a9940793/ISSUES.md#ua-aud-01--bootstrap-identifiers-are-not-bound-to-their-intended-initial-authority): Bind UserAccount bootstrap identity to an immutable creation authority.
- [x] [Completed: Codex-UA-AUD-02] UA-AUD-02: Verify the confirmed creation transaction during pool setup recovery.

## Pool Automations

- [x] [Completed: Codex-Automations] Implement ADR 0007 automation publishing, AI authoring, provider deployers, sample verification, and pool attachment proposals.
- [x] [Completed: Subagent-Automations-Architecture] Replace manifest-only automation stubs with ADR 0007 on-chain `AutomationDeployer`, `Automation` instance, `AutomationInstallation`, SOL vault/pull settlement, CPI lifecycle hooks with parent-deployer interaction, reference provider program, and downstream client/UI revisions.
- [x] [Completed: Subagent-Automations-Cleanup] Remove remaining manifest-authoring middleware, `default_config` deployer coupling, and legacy manifest UI/skill/test artifacts so `AutomationDeployer` is a pure provider factory and configuration is authored per pool at installation time.

## Maintenance

- [ ] [Claimed: Codex-Pool-Scope | Deadline: 2026-12-21T03:43:57Z] Clean up the task list, keep automation scope to the pool interface, and verify per-cycle spending against member limits.
