# ADR 0011 release verification

Checks for the [ADR 0011](0011-rollover-liveness.md) implementation on
`next-release`, 2026-12-31. The [rollout inventory](../../../fixtures/adr11/README.md)
covers fresh initialization, legacy evidence and the archived devnet deployment.
All transactions in this verification used disposable local ledgers.

## Reproduce the checks

Start at the repository root with workspace dependencies installed, Chromium for
Playwright, Anchor 1.1.2 and Solana CLI 3.1.10. The run used Node 26.13.1 and
Rust 1.100.1. Keep the order below because the ordinary pool test rebuilds
the default program and each Anchor build replaces the previous binary.

```sh
cargo test -p comfi
cargo test -p comfi --features testing
anchor build -p comfi
npm run check:idl
npm test
npm run typecheck
npm run test:e2e -- --workers=3
npm run test:e2e:pool-setup
anchor build -p reference_automations
anchor build -p comfi -- --features testing
npm run check:idl
bash scripts/adr11-localnet.sh settlement
bash scripts/adr11-localnet.sh funding
bash scripts/adr11-localnet.sh closure
bash scripts/adr11-localnet.sh automation
bash scripts/adr11-localnet.sh automation --provider-failure
```

The [runner](../../../scripts/adr11-localnet.sh) uses loopback RPC ports
18220, 18520, 18320 and 18420 respectively. Each run creates its own ledger,
administrator, freeze-enabled mint and fixture directory. It removes them on
exit. Both automation variants share a port and run sequentially.
Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` for a separately installed browser.
The verification used the cached Chromium headless shell revision 1243.

## Build and client results

| Check | Observed result |
| --- | --- |
| Native tests | 214 passed in each configuration. Both runs included ballot eligibility, stale checkpoints, budget conflicts, deferral windows, retries, payment conservation and recovery. |
| Anchor | Both ComFi builds and the reference provider built successfully. The generated ComFi IDL matched the versioned fixture byte for byte in both profiles. The declared, configured, keypair and IDL program IDs agreed. |
| Workspace | 268 tests passed, zero skipped. The localnet bootstrap negative checks and workspace type checks passed. |
| Browser | All 41 Chromium cases passed. The separate pool setup browser case and ordinary-build contract checks passed through three timed rollovers, budget acceptance, capped spending, failed-write rollback and a closure ballot spanning publication. |
| Compatibility | Both readers decoded the same published data. The isolated legacy upgrade preserved approval, ballot and receipt evidence, balances, closure tally, edit history and account links. |

## Localnet results

- [Settlement](../../../scripts/test-rollover-settlement.mjs) ran four pools
  through seven boundaries each. Alternating nonmember wallets resumed one
  transaction at a time. Batches of 1 and 20 and opposite payment orders
  produced identical vault balances, recipient deltas, reserves, benefit
  indices, capital and operation counts of 2, 5, 7, 4, 4, 7 and 8.
  A confirmed failure of the second instruction rolled back the first
  transfer and preserved the journal byte for byte. Omitted publication
  evidence, a stale batch, a locked deposit and frozen rebate delivery were
  rejected. The final payment and reward were 25 and 1.25 USDC. With one
  atomic unit too little for a rebate, payment was 125.500001 and reward zero.
- [Funding](../../../scripts/test-release-funding.mjs) counted two requests
  totaling 110 USDC once despite a duplicate approval. A 100 USDC budget
  failed before a fresh vote. Exact cash and 112 USDC paid in full. An invalid
  destination rejected the entire 111 USDC budget. A frozen account exercised
  both deferral and failure. Three failed attempts produced one successor per
  approval per attempt, with fresh votes and no further retry after rejection.
  The inventory crossed the 64-entry page boundary. Two signers raced one
  scan checkpoint and only one succeeded.
- The terminal funding case used a one-cycle automatic closure threshold and
  a winning ballot. It interrupted the terminal, outcome, tally and completion
  phases. Two shortfalls and one delayed approval recorded no successors.
  The creator received the entire 100 USDC vault.
- [Closure](../../../scripts/test-closure-claims.mjs) exercised a late tally,
  an unstarted owed boundary, a failed batch followed by peer resumption,
  expired recovery, notice and a 40 USDC creator refund. With 50 USDC in the
  vault, the recipient retained 30 USDC across recovery and publication.
  Recovery refunded 20 USDC. Publication refunded 19.25 USDC and earned the
  cranker 0.75 USDC. Paying one liability first left both outcomes unchanged.
  Frozen delivery resumed after closure. Single and split tallies, reversed
  claims and a 45 USDC outstanding payment preserved eviction escrow and
  voluntary exit balances. Settled vaults ended at zero.
- [Automation](../../../scripts/verify-automation-localnet.mjs) exercised
  installation, booking, rewards, payment, revocation and closure. Two
  reverting calls left the failed receipt pending in the effects phase.
  The other installation committed once. Expiry allowed publication with
  three operations, then a fresh successor vote. Stale authority could not
  create a replacement.

## Scope and diagnostics

The testing build accelerates cycles. [Synthetic genesis snapshots](../../../scripts/release-genesis.mjs)
move the test clock relative to deadlines without waiting hours. The terminal
case also sets the automatic closure threshold in its genesis account.
These tests verify program behavior against the supplied account states.
They do not measure real cluster latency or authorize live upgrades.

Anchor emitted macro cfg warnings and the SBF tools warned about unresolved
Solana syscalls. Local execution exercised the built artifacts. Node reported
module-type inference and used the JavaScript bigint fallback.

No outstanding test failures remained in the final runs. Earlier runs
encountered restricted loopback access and a shell parsing error while
the runner was being edited. Clean runs with local socket access and the
finished runner exited successfully.
