# ADR 0012 release verification

**Retained upgrades are blocked.** The [deployment inventory](../../../fixtures/adr12/README.md)
records no reward budgets on the archived pre-reward devnet version. The
mainnet lookup covered one program ID. The old localnet snapshot lacks SPL
balances and transaction history. Any other ledger is unresolved. No live
deployment, balance audit or migration was performed for this verification.

Checks on 2027-01-01 covered `next-release` at `70e5ffa`. The program
checks started at `464ceea`. Between those commits only web files and
TASKLIST.md changed. Browser and workspace checks used the combined tree.
See [F1–F4](../../../ISSUES.md) for the remaining risks.

## Reproduce

Use Node 26.13.1, Rust 1.100.1, Anchor 1.1.2 and Solana 3.1.10 with
workspace dependencies installed. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`
to a local browser if needed. This run used headless Chromium revision 1243
(153.0.8010.12). Run sequentially from the repository root. Each Anchor
build replaces its previous artifacts. Use only disposable loopback ledgers.

```sh
# macOS arm64 with the cached revision used for these checks
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$HOME/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell"
npm test
npm run typecheck
npm run build
npm run test:e2e -- --workers=3
cargo test --locked --workspace
cargo test --locked --workspace --features testing
anchor build -p comfi
npm run check:idl
npm run test:localnet:upgrades
npm run test:e2e:pool-setup
npm run user-account:test-production
npm run user-account:localnet
# When ready, run npm run test:e2e:user-account in another terminal.
# Stop user-account:localnet with Ctrl+C before continuing.
anchor build -p reference_automations
anchor build -p comfi -- --features testing
npm run check:idl
bash scripts/adr11-localnet.sh recovery
bash scripts/adr11-localnet.sh settlement
bash scripts/adr11-localnet.sh funding
bash scripts/adr11-localnet.sh closure
bash scripts/adr11-localnet.sh automation
bash scripts/adr11-localnet.sh automation --provider-failure
```

On a fresh clone use the repository's localnet program keys for artifact
identity checks. Compare the output of `solana-keygen pubkey
target/deploy/comfi-keypair.json` after pool setup with `declare_id!`,
`Anchor.toml` and the IDL. Keep these public fixture keys off live networks.

The profile and pool runners share port 18899. The
[release runner](../../../scripts/adr11-localnet.sh) uses separate temporary
ledgers and synthetic genesis states to exercise historical accounts, cycle
boundaries and notice periods. The [upgrade rehearsal](../../../scripts/localnet-upgrades/run.sh)
starts from the checkout and builds temporary variants. Instruction rollback
and field migration preserved balances, approvals, receipts, closure tally
and profile links. It did not migrate a deployed historical layout.

## Build and client evidence

- Rust passed 229 tests per configuration (219 ComFi, four reference
  automation and six UserAccount). Workspace tests passed 276 with zero
  skipped, plus the localnet tools shell checks. Type checks and web build passed.
- The default and testing ComFi builds matched the
  [IDL fixture](../../../fixtures/adr11/comfi.json) byte for byte after
  regeneration. SHA-256 was
  `f3218f7ba897fc26c1a71eeb7be97cd1903c350f8fe99826a4963d1593e7b2f7`.
  Declaration, Anchor config, local keypair and IDL agreed on
  `3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP`.
  The [inventory tests](../../../scripts/adr12-inventory.test.mjs) require
  the creator exit and both ordinary admissions and reject reward entry points.
  Deposit history tests counted only the initial deposit in historical
  sponsored transactions.
- Anchor emitted macro configuration warnings, the SBF tools warned about
  unresolved syscalls and Vite flagged large bundles. Localnet execution
  exercised the built programs. Node used the JavaScript bigint fallback.

## Wallet parity

All 45 browser cases passed. [Membership tests](../../../apps/web/e2e/membership.spec.ts)
used simulated extension providers and RPC responses. Phantom, Backpack
and ComFi signed the same 10 USDC join, 1.234567 USDC deposit and pause
without a swap. All rejected a below-minimum deposit. Phantom and ComFi
tested an 8 USDC shortfall, Backpack tested zero and low SOL. Cancellation,
recheck and wallet switching protected pending actions. The invitation
test crossed browser contexts. The recovery runner separately verified
open and governance-approved vouched admission against the program.

The [pool browser case](../../../apps/web/localnet-e2e/pool-setup.spec.ts)
used testing UserAccount and default ComFi on a live local validator. A
missing receipt delayed verification. After one deployment, the selected
wallet held 74 of 100 test USDC and the vault held 25, consistent with
the 1 USDC enrollment fee. The creator deposited another 3, paused and
requested departure. Reload recovered the receipt and switching to the
mock wallet showed no membership. The [contract checks](../../../scripts/user-account/test-pool-contract.mjs)
also exercised three timed rollovers, spending limits and rollback.

## Profile scope

All four [profile browser cases](../../../apps/web/localnet-e2e/user-account.spec.ts)
passed on the testing validator. They covered creation, reload, profile
update, backup restore, a simulated legacy conflict and concurrent setup
in two tabs. With a simulated extension, connection and cancellation collected
no signatures. After an interrupted confirmation, the app recovered the same
profile and wallet from chain state at sequence two without a second link
transaction. The new wallet still held zero SOL.

The [link tests](../../../scripts/user-account/test-profile.mjs) verified
both wallet signatures, software authenticator approval, encrypted recovery,
retry and replay rejection. Missing signatures, stale or expired approvals,
wrong profiles and wallet substitution failed. The [UserAccount program](../../user-account/src/lib.rs)
gates creation, updates and linking on `testing`. The ordinary binary rejected
creation with `LocalnetOnly` and initialized no accounts. This test exercised
bootstrap only. The [software authenticator](../../user-account/README.md)
does not establish a production WebAuthn ceremony. Profile links grant no
pool authority.

## Enrollment reconciliation

The [recovery runner](../../../scripts/test-closure-claims.mjs) rejected
legacy funding and sponsored joins. Across five synthetic budget lifetimes,
four vaults started with 1,000,007 atomic USDC units each and one started
empty. Each funded vault included seven units above face value. No subsequent
credits or rewards occurred. Creator returns totaled **4,000,028 units**,
leaving zero. Each budget and vault closed and both accounts' rent returned
in SOL. Cancellation preserved pool, control, pool vault and creator member
accounts byte for byte.

The four funded paths covered ordinary cancellation, immediate seal,
publication handoff and expired recovery. A frozen destination left both
accounts intact until thaw and retry. Wrong signer, owner, mint, vault,
duplicate cancellation, queued closure and rollover attempts failed.
These synthetic balances do not establish exposure on any retained ledger.

## Settlement and closure

- [Payment intent](../../../scripts/test-rollover-settlement.mjs) survived
  authority changes and recreation at the approved address and mint.
  Substitution and wrong mint failed. A frozen second transfer rolled back
  both payments. The final 25 USDC payment earned a capped 1.25 USDC rebate.
  A separate 125.500001 USDC payment left one unit too little for a rebate
  and earned zero.
- [Funding](../../../scripts/test-release-funding.mjs) paid 110 USDC from
  exact and surplus budgets. The conflicting 111 USDC case paid zero.
  Terminal shortfall created no successor and returned all 100 USDC.
- [Closure](../../../scripts/test-closure-claims.mjs) preserved 30 USDC
  of accepted payments from 50 USDC across payment orders. Recovery left
  20 for refunds. Publication left 19.25 for refunds and 0.75 for the
  cranker. A 10 USDC payment between batches left 20 outstanding and
  invalidated the stale checkpoint. Missing records and early refunds failed.
  Frozen delivery resumed after thaw. Reversed claims preserved eviction
  escrow and voluntary exit balances.
- An automatic seal before the vote deadline applied zero notice, including
  after late finalization. A matured winner kept its one-hour notice for
  both member and eviction refunds. Both succeeded after expiry. Rust tests
  covered the exact deadline and preserved legacy timing.
- [Automation](../../../scripts/verify-automation-localnet.mjs) verified
  funding, permissionless cranks, revocation and a separate closure ballot.
  The failure run isolated a reverting provider while another installation
  succeeded, then verified expiry, publication and a fresh successor vote.
