# ComFi task list

## Wallets and onboarding

- [ ] [Claimed: Codex-Wallet | Deadline: 2026-12-21T09:21:44Z] Record an ADR and update the backlog for bring-your-own-wallet signing, sponsored pool onboarding, removal of delegated transaction authority and personal USDC-to-SOL swaps.

## Pool automations

Keep the [pool interface](programs/comfi/adrs/0007-pool-service-automations.md) limited to governance, installation, spending authorization and settlement. Providers decide when to request payment and how to fulfil a purchase.

- [x] [Completed: Codex-Cycle] Let an active automation use a member-style USDC spender limit and withdrawal requests against the shared pool treasury without voting rights.

## Copilot

<a id="5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb"></a>

- [ ] Connect supported commands and manual approvals to wallet signing and transaction confirmation.
- [ ] Record confirmed actions and failures in the audit log.
- [ ] Let users choose advisory, supervised or delegated operation and opt into individual actions such as cycle rollover, proposal execution, vouching, voting and refund claims.

## Maintenance

- [ ] Align the localnet deployment authority and bootstrap administrator. Verify that a fresh pool initializes without copying keys manually.
- [x] [Completed: Codex-Pool-Scope] Clean up the task list, keep automation scope to the pool interface, and verify per-cycle spending against member limits.

## History

<a id="3-comprehensive-pool-understanding-web-app-appsweb"></a>
<a id="4-member-invitation--webhook-like-onboarding-pipeline-appsweb"></a>

See the [previous task list](https://github.com/siddtheshah/comfi/blob/2068fbca9c06c799e2fedab3c814514ae9c1e551/TASKLIST.md) for completed work and audit references. Track open findings in [ISSUES.md](ISSUES.md).
