# ComFi open findings

Review of `70bffc0..da2d32f` on 2027-01-01. These findings concern
custody, payment intent and refund timing. The code review found no
confirmed theft or unauthorized transfer. It did not audit live balances.
See the [work plan](TASKLIST.md#adr-0012-implementation-scope).

## F1 — Unused enrollment USDC can be stranded

**High · confirmed code regression · 12.01–12.02.** [Cancellation](programs/comfi/src/enrollment.rs#L147)
now requires [ensure_idle](programs/comfi/src/pool.rs#L1024). The
[winning deadline](programs/comfi/src/ballot.rs#L186) continues to reject
that call after voted closure, including after recovery. The creator's
separate budget vault is outside the pool refund calculation. This can
lock unused USDC indefinitely. Exposure depends on retained balances.
Preserve a creator-only exit through retirement under [ADR 0012](programs/comfi/adrs/0012-wallet-onboarding.md).

## F2 — Withdrawal destination and beneficiary may diverge

**High priority · conditional risk · 12.07.** [Budget validation](programs/comfi/src/budget.rs#L259)
and [settlement](programs/comfi/src/payments.rs#L6) bind the token account
address and mint. The liability's beneficiary field identifies the requester,
which can differ from the destination owner. If ownership changes before
payment, the approved address can credit a different controller. The longer
settlement window extends exposure. The review did not establish that this
ownership assumption originated in ADR 0011 or that a caller can substitute
a different address.

[Decision for 12.07](programs/comfi/adrs/0011-rollover-liveness.md#withdrawal-payment-intent).
Voters authorize the exact SPL account and pool mint. Changes in token
authority remain a disclosed risk. The [settlement tests](scripts/test-rollover-settlement.mjs)
and [closure retries](scripts/test-closure-claims.mjs) verify that the
destination cannot be substituted or paid twice.

## F3 — Closure lacks a full liability journal check

**Medium · verification gap · 12.08.** [Recovery](programs/comfi/src/control.rs#L349)
discards staged progress. [Tally](programs/comfi/src/pool.rs#L3128) verifies
aggregate reserves and walks members. The declared closure and liability
cursors do not traverse the journal. [Client status](extensions/comfi-mcp/src/rollover.ts#L432)
interprets some unaccepted records as closed. This leaves the independent
reconciliation required by [ADR 0011](programs/comfi/adrs/0011-rollover-liveness.md#independent-closure-vote-shared-settlement-lock)
incomplete. No reserve shortfall or duplicate payout was demonstrated.

## F4 — A pending ballot can delay automatic closure refunds

**Medium · timing risk · 12.09.** [Voting](programs/comfi/src/ballot.rs#L350)
records a future winning deadline when yes votes reach threshold.
[Refund eligibility](programs/comfi/src/pool.rs#L1087) applies notice for any
positive winning deadline. An automatic seal before that deadline can
therefore delay refunds under a ballot that had yet to expire. Verify the
race and retain the notice applicable to the actual closure decision.
