# ComFi and UserAccount backend audit — open issues

Audited 2026-10-29 on **`next-release`**, code baseline **`d7968cc9fc12107e91a5d33c314e83ac69d7dd44`**. The audit claim commit changes only `TASKLIST.md`. This report supersedes the discarded audit of `work`; all retained findings were rechecked against this branch.

Scope: both Anchor programs (`programs/comfi` and `programs/user-account`), their account constraints and authorization, ComFi accounting/governance/member lifecycle, sponsor quotes, account/profile clients, encrypted authenticator storage, wallet signing/confirmation, account-to-pool creation and recovery, and rollover clients.

**Current authority boundary:** UserAccount creation/profile updates are an explicitly localnet-only software-authenticator slice. Ordinary builds reject both operations. The browser checks active UserAccount wallet links before pool setup, but ComFi still authorizes pool operations through wallet-bound Member PDAs. Real WebAuthn, wallet/passkey lifecycle, withdrawal tickets, production cluster/origin policy, and UserAccount-based pool authority are documented follow-up work, not implemented security guarantees. Those deliberate scope limits are not counted as vulnerabilities here.

This tracker contains **open findings only**. The November 30, 2026 review used `next-release` at `ab31db3` and reconciled the remediation commits in [TASKLIST.md](TASKLIST.md#9-backend-audit-remediation) with the current code. COMFI-AUD-01, COMFI-AUD-03, and COMFI-AUD-08 have partial fixes and remain open with updated scope.

## Findings

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| COMFI-AUD-01 | High | Ending-cycle votes still use the next cycle’s electorate | Current rollover and threshold code trace |
| COMFI-AUD-03 | High | Junior closure refunds can still depend on claim order | Current spend and settlement code trace |
| COMFI-AUD-05 | High | Zero mature voters disables the voting maturation requirement | Eligibility/threshold trace |
| COMFI-AUD-08 | High | Keeper and console can omit threshold-met proposals during rollover | Current client and rollover code trace |
| COMFI-SEC-03 | Medium | Cycle-zero creator capital can still be reclassified as non-conferred | Native program-helper reproduction; impact conditions below |
| COMFI-AUD-09 | Medium | Partial creator deposits are omitted from consumable surplus | Native helper reproduction using initialization/deposit accounting |
| COMFI-AUD-10 | Medium | Sponsor service has no working on-chain quote format/signing adapter | Wire-format comparison |
| COMFI-AUD-11 | Medium | Sponsored alias changes bypass inactive-member restrictions | Direct/sponsored handler comparison |
| COMFI-AUD-12 | Medium | Wallet load silently replaces invalid stored key material | Executed wallet/storage reproduction |
| COMFI-AUD-13 | Medium | Wallet reports arbitrary SPL-token balances as USDC | Executed wallet/RPC reproduction |
| UA-AUD-01 | Medium | A disclosed creation ID can be reserved by another authenticator/wallet | Actual UserAccount local-validator reproduction |
| UA-AUD-02 | Medium | Successful pool recovery is blocked by subsequent legitimate Member/Pool changes | Executed recovery-helper reproduction |

### COMFI-AUD-01 — Ending-cycle approvals still use the next cycle's voting denominator

**Locations:** [`roll_cycle`](programs/comfi/src/pool.rs#L1952), [`process_cycle_proposals`](programs/comfi/src/pool.rs#L1651), [`required_votes_for_pool`](programs/comfi/src/pool.rs#L1195).

Commit `a376440` scales vote weight and the denominator by proposal duration. The denominator still reads live member counts after rollover has rebuilt them for the next cycle. Manual finalization also uses live counts.

**Remaining case:** A one-cycle `ApproveWithdrawal` proposal with a 5001-bps threshold and one YES needs two votes with three mature voters. If the next cycle stays funded but has only one mature voter, it needs one vote. The added changing-cohort regression uses a two-cycle proposal, where duration scaling happens to preserve the two-vote requirement.

**Required fix/check:** Use the electorate from the intended voting boundary in both rollover and manual finalization. Cover changing cohorts with one-cycle and multi-cycle proposals, including chunked rollovers.

### COMFI-AUD-03 — Junior closure refunds can still depend on claim order

**Locations:** [`spend`](programs/comfi/src/pool.rs#L2571), [`enter_closure`](programs/comfi/src/pool.rs#L923), [`claim_closure_refund`](programs/comfi/src/pool.rs#L2712).

Commit `457f40e` attributes proposal-approved withdrawals to the funded group and reserves outstanding senior and escrow liabilities before paying a junior claimant. The closure denominator still uses remaining conferred capital, which can differ from the sum of outstanding junior claims.

**Remaining case:** Spending under a cycle cap is still attributed entirely to the requester. If that spend exceeds their lifetime conferred contribution, their junior claim floors at zero and the other members' claims can add up to more than the capital available for junior refunds. Each payout is capped by what remains in the vault after reserving senior liabilities, so junior claimants can receive different amounts depending on claim order.

**Required fix/check:** Reconcile the denominator with aggregate junior claims, or constrain spends to prevent the mismatch. Test personal spends above the requester's contribution, unequal junior claims, and claim permutations through actual token transfers.

### COMFI-AUD-05 — A zero-sized mature electorate grants immature members governance rights

**Locations:** [proposal eligibility](programs/comfi/src/pool.rs#L2076), [vote eligibility](programs/comfi/src/pool.rs#L2179), [threshold fallback](programs/comfi/src/pool.rs#L1188).

Both maturation checks are conditional on `pool.voting_member_count > 0`. When the count is zero, all currently funded members can propose/vote immediately, and threshold calculation falls back to `funded_member_count`.

**Trigger:** Existing mature voters stop funding while a sufficient cohort of admitted newcomers funds for its first cycle. For example, two newly funded members in a three-member pool satisfy the default funding quorum but have zero mature voters. Despite `voting_maturation_cycles == 2`, they can vote on queued proposals and create new governance proposals. The founder's explicit initialization exception does not require this general fallback.

**Required fix/check:** Enforce individual maturation regardless of the aggregate count. Keep any bootstrap exception explicit and limited; retain a deliberate recovery/closure path when no eligible electorate remains. Test zero mature voters with a healthy funding quorum, and a sole eligible founder separately.

### COMFI-AUD-08 — Rollover clients can omit threshold-met proposals

**Locations:** [`buildRolloverRemainingAccounts`](apps/testing/src/backend/localnet.ts#L267), [`processPoolCycleRoll`](scripts/crank-keeper.mjs#L70), [`roll_cycle`](programs/comfi/src/pool.rs#L1952).

Commit `e64a126` updates the keeper and testing console to use the current timing fields, follow the member pointer chain, and resume bounded member chunks. Both clients select proposals for the final chunk using the pool state available before submitting that transaction. The program applies the last chunk's member transitions and reevaluates the lock before resolving proposals.

**Remaining case:** For a threshold-triggered proposal before its deadline, a change in the electorate or lock state during the last chunk can make the proposal eligible under the program's calculation even though the clients omitted its account. When resuming, the clients also pass the already-advanced current cycle to proposal selection while the program resolves against the ending cycle.

**Required fix/check:** Align proposal account selection with the program's ending-cycle and final-chunk rules. Cover eligibility changes during the last chunk and proposal accounts that approach the transaction size limit.

### COMFI-SEC-03 — `funded_cycle == 0` still confuses previously conferred capital with unfunded deposits

**Locations:** [`non_conferred_amount`](programs/comfi/src/pool.rs#L1064), [creator initialization](programs/comfi/src/deployer.rs#L195), [`process_cycle_members`](programs/comfi/src/pool.rs#L1793), [`leave_pool`](programs/comfi/src/pool.rs#L2629).

The former ghost-unfunded finding is narrower but not fully resolved. A creator funded at cycle 0 also has `funded_cycle == 0`. After their first unfunded/paused rollover, `non_conferred_amount()` returns **all lifetime contributions**, including capital already conferred in cycle 0; this is the same sentinel used for never-funded members.

**Native reproduction:** Initialize a cycle-zero creator with 100 conferred units and no surplus, then process the first unfunded rollover. The member reports a 100-unit senior claim while `pool.total_non_conferred_capital == 0`. Both leave and closure use this classification, and senior refunds do not deduct prior benefits.

**Impact qualification:** Current default gated admission and cycle delays constrain obtaining other members' deposits before that first rollover; this reproduction alone does not establish an unconditional drain of a default multi-member pool. It does establish inconsistent senior accounting, possible refund lockout after fees/spending, and an over-prioritized claim in pools whose admission/history permits other capital to be present.

**Required fix/check:** Track actual never-conferred principal explicitly; do not infer it from funded status or a valid cycle number. Test the cycle-zero creator after funding loss, pause, sponsored charges, deposits, leave, eviction, and closure.

### COMFI-AUD-09 — Below-obligation creator deposits disappear from usable surplus

**Locations:** [`create_pool`](programs/comfi/src/deployer.rs#L195), [creator member fields](programs/comfi/src/deployer.rs#L310), [`deposit`](programs/comfi/src/pool.rs#L1441), [rollover funding](programs/comfi/src/pool.rs#L1765).

The below-obligation creation branch records the initial deposit as pool non-conferred capital but initializes member surplus to zero. Subsequent deposits add only new amounts to surplus, while rollover funds members exclusively from surplus.

**Reproduction:** With obligation 100 and a minimum permitting an initial deposit of 40, create the pool and deposit another 60. Lifetime deposited/contribution totals are 100, and the pool reserves 100, but usable surplus is only 60. The native rollover helper leaves the creator unfunded. They must supply an extra 40 to become funded, and the original 40 remains outside normal surplus accounting.

**Required fix/check:** Initialize the unfunded creator's surplus with the entire initial deposit, consistently with admitted/direct-join deposits. Test partial initial deposits plus exact top-ups through actual handlers and reconcile aggregate non-conferred capital after rollover and closure.

### COMFI-AUD-10 — Sponsor quotes cannot currently be consumed by the program

**Locations:** [`SponsorQuoteService.sign`](services/sponsor-api/src/service.ts#L105), [`canonicalQuote`](services/sponsor-api/src/canonical.ts#L15), [`SponsorQuote`](programs/comfi/src/pool.rs#L1300), [`verify_preceding_ed25519_quote`](programs/comfi/src/pool.rs#L95).

The service signs sorted JSON strings and ships only an HMAC signer. The program verifies an Ed25519 instruction over Borsh `SponsorQuote` bytes. The schemas also disagree: UUID/string IDs versus `[u8;32]`, ISO expiry versus Unix seconds, string action versus enum, and extra service fields. A simple switch from HMAC to signing the same JSON with Ed25519 still fails the program's byte-for-byte check. There is no production adapter or transaction-level integration test in this checkout. The service README acknowledges this outstanding gap.

Separately, the advertised `actionDigest` and program binding are absent from the on-chain quote, so the verifier cannot enforce the advertised binding to alias/encryption arguments and program domain after an adapter is added.

**Required fix/check:** Define a shared, versioned signing payload with action-argument/domain binding, canonical binary encoding, Ed25519 signing, explicit ID/expiry conversion, and transaction construction. Test one API-issued quote through the real instruction, plus altered arguments, wrong authority/program, expiry, and replay rejection. Keep enrollment/capacity quotes documented as unsupported until corresponding program instructions exist.

### COMFI-AUD-11 — Sponsored alias changes remain available to departed members

**Locations:** [`set_alias`](programs/comfi/src/pool.rs#L1465), [`run_sponsored_set_alias`](programs/comfi/src/pool.rs#L1494), [`RunSponsoredSetAlias`](programs/comfi/src/pool.rs#L242).

The direct alias handler requires `MemberStatus::Active`. Its sponsored equivalent checks quote signature, member/pool binding, expiry, and allowance, but never checks member status. Member PDAs survive departure/eviction, so a Leaving/Exited/Evicted wallet can still mutate its alias and charge pool conferred funds using a valid unused quote. An off-chain policy check does not revoke a quote issued immediately before the status change. This path requires a valid Ed25519 quote; it is not a signature bypass.

**Required fix/check:** Apply the same active-member restriction in both account/handler paths and explicitly define funded eligibility for pool-paid actions. Test a valid quote issued before leave/eviction and submitted afterward; assert no alias, receipt, allowance, or vault mutation on rejection.

### COMFI-AUD-12 — Invalid persisted wallet data is overwritten instead of preserved for recovery

**Location:** [`getOrCreateInBrowserKeypair`](apps/web/src/in-browser-wallet.ts#L193).

If stored key import throws for any reason, loading the wallet silently generates another key and writes over the same storage slot. Startup neither surfaces an error nor retains the original bytes. A format/decoder regression can therefore replace an existing funded wallet's only locally stored recovery material and present the user with a different identity.

**Executed reproduction:** Supply storage whose existing value fails import and count writes. A call to `getOrCreateInBrowserKeypair` completes successfully and performs one write replacing the existing value.

**Required fix/check:** Generate only when no key exists. Preserve invalid material, fail visibly, and require an explicit recovery/replacement action. Test malformed/legacy values and decoder failure with zero storage writes; keep valid-key and missing-key cases separate.

### COMFI-AUD-13 — The displayed USDC balance sums all SPL mints

**Locations:** [`refreshBalances`](apps/web/src/wallet.tsx#L224), [`fetchUsdcBalance`](apps/web/src/in-browser-wallet.ts#L258).

`refreshBalances` omits the optional mint argument. The helper consequently queries every account owned by the SPL Token program, sums token UI amounts across unrelated mints/decimals, and formats the result as dollars. A wallet with no USDC can appear to hold USDC simply by receiving another token.

**Executed reproduction:** Mock a successful token-account response containing 999 units of an unrelated SPL token. The actual helper sends a program-wide filter and returns `$999.00`.

**Required fix/check:** Resolve and require the configured cluster's USDC mint, filter by that mint, and sum its atomic units using its validated decimals. Test mixed mints, multiple USDC accounts, no USDC, and malformed RPC responses.

### UA-AUD-01 — Bootstrap identifiers are not bound to their intended initial authority

**Locations:** [`CreateUser`](programs/user-account/src/lib.rs#L199), [`creation_payload`](programs/user-account/src/lib.rs#L293), [persist-before-submit/retry](apps/web/src/UserAccountPanel.tsx#L49), [`fetchUserAccount`](apps/web/src/user-account.ts#L164).

The UserAccount PDA is derived only from a caller-selected `user_id`. The wallet and authenticator must authorize the contents of their own request, but there is no ownership proof for the identifier itself. A different wallet/authenticator can submit an independently valid bootstrap using the same disclosed ID before the intended creation is included.

**Actual local-validator reproduction:** Prepare a victim credential and bootstrap transaction, then generate another credential with the same `userId` and a different P-256 key/wallet. Both requests derive the same UserAccount but different links. Submit the second request first: it succeeds, sets sequence 1, and links the second wallet/key. The original creation then fails because the UserAccount is already initialized; the victim client's readback fails because its wallet/passkey links are missing. No victim wallet or authenticator signature was used by the second request. The UI persists the original encrypted credential before submission and offers retries using that same ID, so ordinary retry/load cannot recover from the collision.

**Impact/conditions:** This is a targeted denial of signup/recovery once a pending creation ID becomes observable (for example to the submitting RPC or transaction processor). It is **not** a takeover of an already-created identity or a claim of a production passkey exploit; current account operations are test-build-only. Random 256-bit IDs prevent blind guessing, but do not prevent this disclosed-ID race.

**Required fix/check:** Bind initial identifier allocation to an authenticated immutable creation authority/commitment while keeping later wallet rotations independent of that immutable seed. Provide an explicit, safe conflict recovery path that preserves existing encrypted material. Test two independently signed requests for the same disclosed ID and verify the intended authority cannot be displaced by transaction ordering.

### UA-AUD-02 — Recovery verifies mutable live state as though it were the original creation receipt

**Locations:** [`checkPoolSetup`](apps/web/src/pool-setup.ts#L121), [`verifyPoolSetup`](apps/web/src/pool-setup.ts#L107), [pending deployment UI](apps/web/src/PoolAccountSetup.tsx#L42).

A saved deployment with a confirmed successful signature is reconciled by comparing the current Member deposit total/status and current Pool configuration with the original form. These fields can legitimately change after creation. There is no historical transaction verification or reconciliation path distinguishing a valid subsequent change from a failed/mismatched deployment.

**Executed reproduction against the actual helper:** A matching confirmed setup first returns `verified`. Increase the Member's `deposited_total` by one legitimate deposit, leaving creator, pool, wallet link, ownership, and signature unchanged. Checking the same successful receipt now throws `Pool or Member state does not match the approved setup`. The same happens after valid governance configuration changes or a later departure. This matters after an uncertain confirmation/reload while the pool is used through another client.

**Impact:** `PoolAccountSetup` retains the pending record on this error and disables new form input. Every retry re-enters the same failing verification; neither successful recovery nor a deliberate new deployment is available through the form.

**Required fix/check:** Reconcile the recorded successful transaction and its immutable creation identity/arguments separately from current mutable state. Continue to reject substituted accounts and preserve genuinely pending receipts. Test successful creation followed by deposit, governance modification, pause/exit, reload, and recovery, plus a conflicting creator taking the same pool ID.

## November 30 review verification

- `npm test` passed all 141 Node tests and the localnet tool checks.
- `npm run typecheck` passed across all workspaces.
- `cargo test --locked` passed all 150 Rust tests, including the regressions for the six cleared backend findings.
- Playwright passed 14 targeted checks covering the People tab, wallet switching, network settings, and faucet errors.
- `npm run test:e2e:pool-setup` built and deployed both programs to an isolated validator, then stopped before browser execution. `initialize_global_config` rejected the fixture administrator with `Unauthorized` (6009) because the deployment used a different signer as upgrade authority. The SBF build also reported stack offsets above 4,096 bytes in `CreateProposal` and `Vote`.

## Original audit verification and limits

- Baseline: `next-release` at `d7968cc9fc12107e91a5d33c314e83ac69d7dd44`; native probes compile against this checkout's programs and locked dependency versions. The discarded `work` audit commit was removed from local and remote `work` before this review.
- `npm test`: **129 passed** (5 standalone UserAccount client + 9 console + 111 web + 4 sponsor), with no failed/skipped tests. The console now validates arguments without loading an IDL first; the missing-IDL test failure from the discarded branch audit does not apply here.
- `npm run typecheck`: **passed** across all workspaces.
- `cargo test --locked`: **108 passed** (102 ComFi, 6 UserAccount), no failures/ignored tests. Existing Anchor macro-configuration and unused-variable warnings remain.
- Eight additional native probes against the actual ComFi helpers confirmed the two registry failures, both benefit-transition errors, changed-electorate approval with a healthy funded quorum, wrong eviction threshold, cycle-zero reclassification, and partial-creator funding gap. The probes assert observed defects, not successful fixes. They do not execute token-transfer handlers or replace validator integration tests.
- JavaScript probes executed current keeper, maturity eligibility, wallet storage/balance, and pending-deployment recovery code. A separate settlement-formula model demonstrated claim-order dependence; that formula model is not itself a token-transfer test.
- `npm run user-account:test-workflow`: **passed** on an isolated Solana 3.1.10 validator after Anchor 1.1.2 build/deploy. It verified sponsored bootstrap and browser-client profile updates, **17 rejected bootstrap cases** and **9 rejected profile cases**, including invalid signatures, substituted wallet/payer/arguments, missing proofs/signatures, expiry, sequence, and replay. No signature or sequence bypass was found in this supported mock policy.
- Additional local-validator probes executed the creation-ID race in UA-AUD-01 and the System Program pre-funding rejection used in COMFI-AUD-14. The latter validates the System Program precondition, not the full ComFi admission CPI.
- `npm run test:e2e:pool-setup`: **passed**. Both programs built/deployed; the real browser flow created an account, funded its selected wallet, deployed a pool, verified payments, recovered membership after reload, and checked wallet switching. The runner also passed its account/profile negative cases and ordinary ComFi proposal/voting, two real cycle rolls, spender-limit execution, and three rejection/rollback checks.
- Web production build: **passed**, with existing bundle-size/dynamic-import warnings.
- `npm run user-account:test-production`: **passed**. The ordinary UserAccount binary built/deployed and rejected bootstrap with `LocalnetOnly`; all three prospective accounts remained absent. Both handlers also contain the explicit compile-feature gate.
- Independent read-only report review: **APPROVED**. The reviewer independently passed all 129 Node tests and type checks, reran all eight native probes and the JavaScript probes, and checked source/evidence consistency. The approval covered the original audit report.
- Maximum serialized account sizes at the original audit baseline: Pool **542**, Member **333**, UserAccount **102**, WalletLink **74**, PasskeyLink **107** bytes. No allocation-size defect is claimed.
- No Devnet/Mainnet transaction/deployment or external notification was performed. Production deployments, live authorities, migrations, real WebAuthn ceremonies, and future authority lifecycle/withdrawal-ticket code are outside this verification. All validator tests use temporary local test funds/signers.
