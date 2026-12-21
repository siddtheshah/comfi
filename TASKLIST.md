# ComFi task list

## Pool automations

Keep the [pool interface](programs/comfi/adrs/0007-pool-service-automations.md) limited to governance, installation, spending authorization and settlement. Providers decide when to request payment and how to fulfil a purchase.

- [ ] [Claimed: Codex-Cycle | Deadline: 2026-12-21T04:46:56Z] Add an optional SOL cap per installation per pool cycle. Count all successful draws against the current cycle. Reject draws above the remaining allowance and restore the cycle budget only when the pool advances. Preserve lifetime and per-draw limits.

The existing time window starts at the policy start time. It can cross a pool cycle boundary even when its duration matches the cycle length.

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
