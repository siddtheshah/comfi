# ComFi task list

## Execution and fees

Follow [ADR 0010](programs/comfi/adrs/0010-pool-rebate-eligibility.md) for eligibility and [ADR 0009](programs/comfi/adrs/0009-execution-and-fee-payers.md) for payment. Completed entries record earlier work, including designs since replaced.

| Pool operation | Examples | Who pays |
| --- | --- | --- |
| Rebate eligible — fulfills an approved proposal or runs the pool's own logic | Apply approved changes, settle a specifically approved withdrawal, finalize votes, update member funding, check quorum, tally closure claims | Schedule in `roll_cycle`. Each cranker fronts SOL. Only the completing cranker can receive the optional USDC rebate, once per pool and ending cycle. |
| Opinionated — expresses a choice or exercises discretion | Propose, vote, join, deposit, leave, request a withdrawal, spend under a cap, claim a personal refund | Initiator pays SOL. No pool rebate. |

One-time member and automation withdrawals (`ApproveWithdrawal`) settle **only in `roll_cycle`**. The initiator pays to request a withdrawal. The recipient waits for the first eligible rollover and receives the full amount without a settlement fee. Spending under a cap remains initiator-paid.

- [x] [Completed: Codex-Execution] Record the execution and fee-payer decision, revise ADRs 0007 and 0008, and plan the automation, pool and wallet changes.
- [x] [Completed: Codex-Pool-Rebates] Classify pool operations in the task list and ADR 0009. Restrict pool rebates to work performed in `roll_cycle`, payable to the cranker. The initiator pays for every standalone action, including proposing, voting and separate withdrawals.
- [x] [Completed: Codex-Rebate-ADR] Record ADR 0010 and align ADR 0009 and the backlog. Fulfilling approved proposals and running the pool's own rules qualify for a rollover rebate. Opinionated actions are initiator-paid.
- [x] [Completed: Codex-Withdrawal-Policy] Document rollover-only settlement of all one-time withdrawals in the ADRs and backlog. The withdrawer waits for an eligible rollover and pays no settlement fee.
- [ ] [Claimed: Codex-ADR10-Scope | Deadline: 2026-12-23T21:09:19Z] Scope ADR 0010 alignment against the current program and clients. Break the remaining implementation into ordered tasks with dependencies, open decisions and verification criteria.
- [ ] [Claimed: Subagent-Rollover-Reward | Deadline: 2026-12-21T22:28:00Z] Add a governance-set USDC rebate to `roll_cycle` (default zero). Pay the completing cranker's verified account at most once per pool and ending cycle. Record a pool expense and protect surplus, eviction escrow, refunds and closure claims. Test multiple batches, competing crankers, retries, insufficient funds, automatic closure and unpaid completion without a later claim.
- [ ] Schedule due pool logic and approved proposal fulfillment in bounded `roll_cycle` batches. Cover proposal finalization, execution and closure tallies. Handle the closing state without reopening the pool or advancing a closed cycle. Preserve required signers, timelocks, cycle delays, locks and replay protection.
- [ ] Settle one-time member and automation withdrawals only in `roll_cycle`. Process due approvals after timelock and cycle checks, validate the exact recipient and amount, protect reserves and commit payment and status updates atomically. Reject standalone `spend` and `spend_automation` for these requests, including calls bundled with rollover. Test delayed eligibility, insufficient funds, retries, competing crankers, full payment with zero rebate and unchanged capped spending.
- [ ] Update the keeper, console and web views for pending one-time withdrawals. Show the earliest eligible rollover and confirmed payment separately. Remove manual settlement for these requests and verify receipt without a second transaction from the withdrawer.
- [ ] Test that rollover covers applying an approved limit and settling a specifically approved withdrawal. Verify that requests, votes, proposals and discretionary spending under a cap earn nothing. Verify that separate finalization, execution, closure tallies and capped spends earn no rebate even when bundled with rollover. Cranking must grant no membership, voting or spending rights.
- [ ] Keep the pool keeper (`scripts/crank-keeper.mjs`) focused on `roll_cycle`. Replace lamport-reimbursement messaging in the keeper, console and web views. Show each batch's SOL payer, potential completion rebate and actual USDC payout. Show initiator costs and no rebate for standalone actions. Reconcile uncertain submissions against on-chain state before retrying.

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
