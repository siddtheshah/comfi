# ComFi security audit

**December 1, 2026** · `next-release` (audited at `763b5e9`, reconciled with `origin/next-release` at `e667f3a`)

This review covers implemented authorization, fund custody, settlement, and availability in the ComFi and UserAccount programs and their supporting clients. Five new findings from the December 1 review are listed below, followed by the remaining open findings from the prior audit (available in Git at `517da54:ISSUES.md` and updated through `e667f3a`). Findings resolved on `origin/next-release` (`COMFI-AUD-05`, `COMFI-AUD-08`, `COMFI-AUD-09`, `COMFI-AUD-11`, `COMFI-AUD-12`, `COMFI-AUD-13`, `COMFI-SEC-03`) are omitted.

| ID | Severity | Impact |
| --- | --- | --- |
| [COMFI-AUD-15](#comfi-aud-15--an-existing-vault-can-block-all-new-pools) | High | Pool creation can stall at the shared next pool ID. |
| [COMFI-AUD-16](#comfi-aud-16--closure-can-replace-an-in-use-refund-snapshot) | High | A second approved closure can overwrite closure basis state after settlement begins. |
| [COMFI-AUD-17](#comfi-aud-17--closure-reserves-eviction-escrow-twice) | Medium | Valid junior refunds can be permanently underpaid while escrow is outstanding *(re-verify after `ae37b39`)*. |
| [COMFI-AUD-18](#comfi-aud-18--an-accepted-duration-can-freeze-pool-operations) | High | A stored cycle duration can block rollover, voluntary exit, and governance recovery. |
| [COMFI-AUD-19](#comfi-aud-19--the-testing-api-delegates-local-signers-to-http-callers) | Medium | An exposed testing server lets untrusted HTTP callers use its fixture signers. |

## New findings

### COMFI-AUD-15 — An existing vault can block all new pools

`CreatePool` derives the new pool from the shared `GlobalConfig.next_pool_id` and requires unconditional initialization of the pool's associated token account (ATA). The ATA program allows account creation without the vault authority's signature. It rejects the ordinary create operation if the correct ATA already exists. The failed ComFi transaction leaves the counter unchanged, so unrelated creators still target the same blocked pool ID. Existing pools can continue operating. [Pool and vault constraints](programs/comfi/src/deployer.rs#L187), [counter advance](programs/comfi/src/deployer.rs#L364), [SPL ATA processor](https://github.com/solana-program/associated-token-account/blob/main/program/src/processor.rs#L43-L97).

**Fix and regression** — Create or validate the canonical ATA idempotently, checking its token program, mint, address, and pool authority. Keep initialization of Pool and Member accounts one-time. Verify that an existing valid ATA allows pool creation and that a mismatched token account is rejected.

### COMFI-AUD-16 — Closure can replace an in-use refund snapshot

`execute_close_pool` checks the individual proposal's execution state and timing. A pool that is already closing passes the cycle check, and the handler has no separate open-pool check. While `ae37b39` guarded `snapshot_closure_vault` with `has_snapshotted_closure`, `enter_closure` still unconditionally overwrites `closing_non_conferred_basis` and `closing_conferred_pool_capital` on a second approved closure execution after settlement has begun. Each member can claim only once. [Cycle guard](programs/comfi/src/pool.rs#L923), [closure basis](programs/comfi/src/pool.rs#L931), [closure execution](programs/comfi/src/pool.rs#L2486), [claim accounting](programs/comfi/src/pool.rs#L2792).

**Fix and regression** — Make closing a one-way transition and preserve the first settlement basis after manual or automatic closure. Verify that a second approved closure leaves the basis and every unpaid member's entitlement intact after a partial settlement.

### COMFI-AUD-17 — Closure reserves eviction escrow twice

An escrowed eviction refund stays inside `total_non_conferred_capital` and is also tracked in `total_escrowed_surplus`. Both counters decrease on escrow payout. At baseline `763b5e9`, the junior closure clamp added the escrow counter to the non-conferred balance, reserving the same liability twice. *(Note: `ae37b39` subsequently updated `closure_conferred_refund` to reserve unpaid eviction escrow once as part of `total_non_conferred_capital` and added `test_audit_03_eviction_escrow_and_junior_refund_pay_in_either_order`; re-verify against an actual escrowed eviction flow before closing.)* [ADR invariant](programs/comfi/adrs/0003-member-voluntary-exit-and-governance-eviction.md#L219).

**Fix and regression** — Reserve each liability once and document whether the escrow counter is a subset of non-conferred capital. Use state produced by an actual escrowed eviction in the regression. Check junior and escrow payouts in either order.

### COMFI-AUD-18 — An accepted duration can freeze pool operations

Pool creation and governance configuration updates accept any positive `i64` cycle duration. Both rollover and the cycle freshness guard later add that duration to the cycle start using checked arithmetic. If the sum overflows after initialization or after an approved update takes effect, rollover and the operations that depend on a current cycle fail. Those operations include voluntary exit, executing closure, and proposing or executing a corrective configuration change. A faulty update can therefore strand an existing pool's funds. Staging an update requires governance approval. [Creation validation](programs/comfi/src/deployer.rs#L48), [cycle guard](programs/comfi/src/pool.rs#L897), [rollover](programs/comfi/src/pool.rs#L1952), [configuration execution](programs/comfi/src/pool.rs#L2498), [voluntary exit](programs/comfi/src/pool.rs#L2820).

**Fix and regression** — Define a practical upper bound and use shared validation on creation and configuration updates. Cover overflow at the rollover boundary and a migration or recovery path for pools that already store invalid durations.

### COMFI-AUD-19 — The testing API delegates local signers to HTTP callers

The Vite development middleware accepts unauthenticated JSON requests to its action endpoint. It accepts requests independently of content type and origin, then uses server-held keys to sign actions such as changing the global pause flag. The scope is the testing development server and the signers and cluster configured for it. A network-exposed or forwarded instance can give untrusted callers those capabilities for the configured environment. The backend accepts a configurable RPC URL. [HTTP handler](apps/testing/vite.config.ts#L42), [RPC and signers](apps/testing/src/backend/localnet.ts#L356), [administrator action](apps/testing/src/backend/localnet.ts#L755).

**Fix and regression** — Restrict the signing API to authenticated fixture use on the intended local validator. Enforce a request-origin policy and a body-size limit at the route. Verify that unauthenticated and cross-origin requests are rejected before loading keys or reaching the RPC.

## Continuing security findings

| ID | Severity | Impact |
| --- | --- | --- |
| [COMFI-AUD-01](#comfi-aud-01--ending-cycle-approvals-still-use-the-next-cycles-voting-denominator) | High | Changes in the funded electorate can lower the approval threshold for votes cast in the ending cycle. |
| [COMFI-AUD-03](#comfi-aud-03--junior-closure-refunds-can-still-depend-on-claim-order) | High | Closure uses remaining conferred capital as its denominator, which can be smaller than the sum of outstanding junior claims. |
| [COMFI-AUD-10](#comfi-aud-10--sponsor-quotes-cannot-currently-be-consumed-by-the-program) | Medium | Sponsor service has no working on-chain quote format/signing adapter. |
| [UA-AUD-01](#ua-aud-01--bootstrap-identifiers-are-not-bound-to-their-intended-initial-authority) | Medium, localnet | A disclosed creation ID can be reserved by another authenticator/wallet. |
| [UA-AUD-02](#ua-aud-02--recovery-verifies-mutable-live-state-as-though-it-were-the-original-creation-receipt) | Medium | Successful pool recovery is blocked by subsequent legitimate Member/Pool changes. |

### COMFI-AUD-01 — Ending-cycle approvals still use the next cycle's voting denominator

**Locations:** [`roll_cycle`](programs/comfi/src/pool.rs#L1952), [`process_cycle_proposals`](programs/comfi/src/pool.rs#L1651), [`required_votes_for_pool`](programs/comfi/src/pool.rs#L1195).

Commit `a376440` scales vote weight and the denominator by proposal duration. The denominator still reads live member counts after rollover has rebuilt them for the next cycle. Manual finalization also uses live counts.

**Remaining case:** A one-cycle `ApproveWithdrawal` proposal with a 5001-bps threshold and one YES needs two votes with three mature voters. If the next cycle stays funded but has only one mature voter, it needs one vote. The added changing-cohort regression uses a two-cycle proposal, where duration scaling happens to preserve the two-vote requirement.

**Required fix/check:** Use the electorate from the intended voting boundary in both rollover and manual finalization. Cover changing cohorts with one-cycle and multi-cycle proposals, including chunked rollovers.

### COMFI-AUD-03 — Junior closure refunds can still depend on claim order

Proposal-approved withdrawals now attribute benefit to all funded members. Capped withdrawals attribute benefit to the other funded members and preserve the spender's prior accrual. Closure snapshots the vault before either refund path pays out and reserves unpaid eviction escrow once as part of non-conferred capital.

**Remaining case.** Closure uses remaining conferred capital as its denominator. That amount can be smaller than the sum of outstanding junior claims when allocated benefits exceed an individual member's conferred principal or leave rounding differences. Each payout is capped at the remaining junior balance, so later claimants can receive less.

**Required fix.** Establish a denominator from all outstanding junior claims, including eligible members who have left the linked list. Verify unequal claims and payout permutations against actual token transfers.

### COMFI-AUD-10 — Sponsor quotes cannot currently be consumed by the program

**Locations:** [`SponsorQuoteService.sign`](services/sponsor-api/src/service.ts#L105), [`canonicalQuote`](services/sponsor-api/src/canonical.ts#L15), [`SponsorQuote`](programs/comfi/src/pool.rs#L1300), [`verify_preceding_ed25519_quote`](programs/comfi/src/pool.rs#L95).

The service signs sorted JSON strings and ships only an HMAC signer. The program verifies an Ed25519 instruction over Borsh `SponsorQuote` bytes. The schemas also disagree: UUID/string IDs versus `[u8;32]`, ISO expiry versus Unix seconds, string action versus enum, and extra service fields. A simple switch from HMAC to signing the same JSON with Ed25519 still fails the program's byte-for-byte check. There is no production adapter or transaction-level integration test in this checkout. The service README acknowledges this outstanding gap.

Separately, the advertised `actionDigest` and program binding are absent from the on-chain quote, so the verifier cannot enforce the advertised binding to alias/encryption arguments and program domain after an adapter is added.

**Required fix/check:** Define a shared, versioned signing payload with action-argument/domain binding, canonical binary encoding, Ed25519 signing, explicit ID/expiry conversion, and transaction construction. Test one API-issued quote through the real instruction, plus altered arguments, wrong authority/program, expiry, and replay rejection. Keep enrollment/capacity quotes documented as unsupported until corresponding program instructions exist.

### UA-AUD-01 — Bootstrap identifiers are not bound to their intended initial authority

**Locations:** [`CreateUser`](programs/user-account/src/lib.rs#L199), [`creation_payload`](programs/user-account/src/lib.rs#L293), [persist-before-submit/retry](apps/web/src/UserAccountPanel.tsx#L49), [`fetchUserAccount`](apps/web/src/user-account.ts#L164).

The UserAccount PDA is derived only from a caller-selected `user_id`. The wallet and authenticator must authorize the contents of their own request, but there is no ownership proof for the identifier itself. A different wallet/authenticator can submit an independently valid bootstrap using the same disclosed ID before the intended creation is included.

**Impact/conditions:** This is a targeted denial of signup/recovery once a pending creation ID becomes observable (for example to the submitting RPC or transaction processor). It is **not** a takeover of an already-created identity or a claim of a production passkey exploit; current account operations are test-build-only. Random 256-bit IDs prevent blind guessing, but do not prevent this disclosed-ID race.

**Required fix/check:** Bind initial identifier allocation to an authenticated immutable creation authority/commitment while keeping later wallet rotations independent of that immutable seed. Provide an explicit, safe conflict recovery path that preserves existing encrypted material. Test two independently signed requests for the same disclosed ID and verify the intended authority cannot be displaced by transaction ordering.

### UA-AUD-02 — Recovery verifies mutable live state as though it were the original creation receipt

**Locations:** [`checkPoolSetup`](apps/web/src/pool-setup.ts#L121), [`verifyPoolSetup`](apps/web/src/pool-setup.ts#L107), [pending deployment UI](apps/web/src/PoolAccountSetup.tsx#L42).

A saved deployment with a confirmed successful signature is reconciled by comparing the current Member deposit total/status and current Pool configuration with the original form. These fields can legitimately change after creation. There is no historical transaction verification or reconciliation path distinguishing a valid subsequent change from a failed/mismatched deployment.

**Impact:** `PoolAccountSetup` retains the pending record on this error and disables new form input. Every retry re-enters the same failing verification; neither successful recovery nor a deliberate new deployment is available through the form.

**Required fix/check:** Reconcile the recorded successful transaction and its immutable creation identity/arguments separately from current mutable state. Continue to reject substituted accounts and preserve genuinely pending receipts. Test successful creation followed by deposit, governance modification, pause/exit, reload, and recovery, plus a conflicting creator taking the same pool ID.

## Verification

The new findings are based on source tracing against the checked-out code, the locked Anchor implementation, and the upstream SPL ATA processor. Existing suites passed with `npm test`, `npm run typecheck`, and `cargo test --locked` (150 Rust tests) at `763b5e9`. The new scenarios have no transaction-level verification in this review. No deployment or live-cluster state was checked.
