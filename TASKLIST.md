# ComFi task list

## Execution and fees

- [ ] [Claimed: Codex-Execution | Deadline: 2026-12-21T17:00:45Z] Record the execution and fee-payer decision, revise ADRs 0007 and 0008, and plan the automation, pool and wallet changes.

## Wallets and onboarding

Follow [ADR 0008](programs/comfi/adrs/0008-wallet-funding-and-onboarding.md) for member transactions.

- [x] [Completed: Codex-Wallet] Record an ADR and update the backlog for bring-your-own-wallet signing, sponsored pool onboarding, removal of delegated transaction authority and personal USDC-to-SOL swaps.
- [x] [Completed: Codex-External-Wallet] Support external Solana wallets throughout joining, contributing and signing member actions. Verify users can complete each flow without importing keys or creating a ComFi wallet.
- [x] [Completed: Codex-Enrollment] Implement pool-sponsored enrollment with a separate fee and account creation payer. Enforce eligibility, slot limits and approved costs on-chain. Test a zero-SOL join, duplicate claims, exhausted capacity and missing member consent.
- [x] [Completed: Codex-Retirement] Retire routine sponsored actions across the program, sponsor API, clients and testing console. Mark existing devnet contracts obsolete without migration or backwards compatibility, retain enrollment support and verify ordinary actions need no sponsor quote or pool reimbursement.
- [x] [Completed: Codex-Reserve] Estimate fees and account creation costs before signing. Offer optional, capped percentage-based USDC-to-SOL top-ups from personal funds. Show the full debit and minimum SOL received. Preserve the requested contribution.
- [ ] Test sufficient SOL, low SOL, zero SOL with and without a gasless route, expired quotes, rejected signatures and retries after a confirmed swap. Verify no duplicate conversion or pool debit.

## Pool automations

Keep the [pool interface](programs/comfi/adrs/0007-pool-service-automations.md) limited to governance, installation, spending authorization and settlement. Providers decide when to request payment and how to fulfil a purchase.

- [x] [Completed: Codex-Cycle] Let an active automation use a member-style USDC spender limit and withdrawal requests against the shared pool treasury without voting rights.

## Copilot

<a id="5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb"></a>

- [ ] Remove delegated and autonomous member execution from Copilot, including saved permissions and UI controls. Verify background tasks cannot sign or initiate spending on a member's behalf.
- [ ] Let Copilot advise and prepare transactions for explicit wallet approval. Test cancellation and confirm submission only after signing.
- [ ] Record confirmed actions and failures in the audit log.

## Maintenance

- [ ] Align the localnet deployment authority and bootstrap administrator. Verify that a fresh pool initializes without copying keys manually.
- [x] [Completed: Codex-Pool-Scope] Clean up the task list, keep automation scope to the pool interface, and verify per-cycle spending against member limits.

## History

<a id="3-comprehensive-pool-understanding-web-app-appsweb"></a>
<a id="4-member-invitation--webhook-like-onboarding-pipeline-appsweb"></a>

See the [previous task list](https://github.com/siddtheshah/comfi/blob/2068fbca9c06c799e2fedab3c814514ae9c1e551/TASKLIST.md) for completed work and audit references. Track open findings in [ISSUES.md](ISSUES.md).
