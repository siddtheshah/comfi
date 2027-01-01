# ComFi fund safety findings

The 2027-01-01 review of `70bffc0..da2d32f` found no confirmed theft
or unauthorized transfer. The [ADR 0012 checks](programs/comfi/adrs/0012-verification.md)
cover `next-release` at `70e5ffa` on disposable ledgers. They establish
neither live balances nor the safety of upgrading any retained deployment.

## F1 — Unused enrollment USDC can be stranded

**High · fixed in the tested layout · retained deployments unresolved.**
The old idle check blocked creator cancellation after voted closure. The
[creator exit](programs/comfi/src/enrollment.rs) now accepts closure ownership
and rejects a pending handoff or active rollover. In the
[recovery cases](scripts/test-closure-claims.mjs) all five synthetic budgets
closed, including a frozen transfer retried after thaw. Creators recovered
the entire token balance and both accounts' rent. Pool and member state
remained unchanged across cancellation.

Keep this finding open for any retained reward-capable ledger until its
[deployment gate](fixtures/adr12/README.md#gate-for-retained-deployments)
is satisfied. The old local capture excludes token balances. No evidence
establishes zero exposure on inaccessible or unlisted deployments.

## F2 — Withdrawal destination and beneficiary may diverge

**High priority · accepted payment policy · residual authority risk.**
The [decision](programs/comfi/adrs/0011-rollover-liveness.md#withdrawal-payment-intent)
binds the exact SPL account and pool mint. The requester can designate
a third party. A change in token authority can change who controls payment
without another vote. Browser checks verify pre-vote disclosure and a
mint mismatch blocking approval. [Settlement](scripts/test-rollover-settlement.mjs)
exercised authority changes and account recreation. [Closure retries](scripts/test-closure-claims.mjs)
rejected substitution and duplicate payment. Voters must still assess
the destination and its controller.

## F3 — Closure lacks a full liability journal check

**Medium · resolved in the tested layout.** Previously, the member tally
relied on aggregate reserves. [Bounded reconciliation](programs/comfi/src/reconciliation.rs)
now checks canonical budget, liability, rebate and request records before
refunds. Rust tests reject offsetting reserve errors. Localnet checks
rejected missing evidence, premature tally and stale batches. A payment
between batches invalidated the checkpoint. Resumption preserved the
accepted total and earned rebate across publication and expired recovery.

## F4 — A pending ballot can delay automatic closure refunds

**Medium · resolved in the tested layout.** A future winning deadline
previously imposed notice on an earlier automatic seal. The
[pool tests](programs/comfi/src/pool.rs) cover the deadline boundary and
legacy delays. On localnet, both member and eviction refunds used the
notice fixed at seal. A pending vote imposed no delay, a matured winning
vote blocked both claims during notice, and late finalization left the
original decision unchanged.
