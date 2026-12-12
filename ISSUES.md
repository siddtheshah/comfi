# ComFi security audit

**Updated December 12, 2026** · `next-release`

Open findings are listed first. Original December 1 audit details are available at `7976e88:ISSUES.md`.

## Open findings

### COMFI-AUD-20 — Oversized proposal deadlines can disable governance

**High · source verified.** [Creation](programs/comfi/src/deployer.rs) and [configuration changes](programs/comfi/src/pool.rs) accept any positive deadline count. Proposal creation adds that count to the voting cycle and multiplies its signed conversion by the cycle duration. A configuration deadline of `u64::MAX` overflows the cycle addition, preventing subsequent configuration proposals, including repairs. [Automation proposals](programs/comfi/src/automation.rs) also use signed conversion.

Bound deadlines at every input, use checked conversion, and provide recovery for existing values. Test proposal creation and corrective governance at and above each limit.

### COMFI-AUD-21 — Escrow and ordinary refunds use different shortfall rules

**Conditional · reachability unverified.** In [pool settlement](programs/comfi/src/pool.rs), ordinary senior claims share a shortfall proportionally while eviction escrow requests its full face value. With a vault of 50 and senior claims of 60 plus 40 escrow, the ordinary claim calculates 30. Paying escrow first leaves only 10. Paying the ordinary claim first leaves too little to transfer 40. The funded eviction regression for AUD-17 does not cover this state.

Establish whether a supported flow or legacy pool can enter this state. Define one priority rule for both handlers and check both claim orders against that rule.

### COMFI-AUD-22 — Enrollment accepts unknown operations as capacity increases

**Medium · reproduced in the HTTP adapter.** [The enrollment route](services/sponsor-api/src/http.ts) passes unchecked input to [issueEnrollmentQuote](services/sponsor-api/src/service.ts). For a registered pool with cap 10, an unknown operation with requested cap 12 and one additional sponsored slot returned HTTP 201 and a signed capacity quote. A null body returned HTTP 500. These enrollment quotes are off-chain only.

Validate the request shape and operation before pricing. Assert HTTP 422 for null, missing, and unknown operations and verify the signer is never called.

## Resolved findings

### COMFI-AUD-10 — Sponsor quotes cannot currently be consumed by the program

The [sponsor API](services/sponsor-api/README.md) signs versioned binary quotes bound to the program, member and alias arguments. The [transaction regression](scripts/user-account/exercise-sponsor-api.mjs) checks successful execution and rejection of altered arguments, wrong authority or program, expiry and replay. Enrollment and capacity remain off-chain.

### COMFI-AUD-18 — An accepted duration can freeze pool operations

[Creation](programs/comfi/src/deployer.rs) and [governance](programs/comfi/src/pool.rs) accept 1 second through 366 days. The program and keeper treat oversized legacy periods as 366 days from the original start. Rollover persists the bounded duration and caps previously staged values.

### COMFI-AUD-17 — Closure reserves eviction escrow twice

The [escrow regression](scripts/test-closure-claims.mjs) executes an eviction without a payout destination, then verifies both junior claims and the escrow transfer in either order. [ADR 0003](programs/comfi/adrs/0003-member-voluntary-exit-and-governance-eviction.md) documents why escrow is already included in non-conferred capital.

### COMFI-AUD-16 — Closure can replace an in-use refund snapshot

[Closure](programs/comfi/src/pool.rs) now preserves its original basis even if the shared transition is called repeatedly. The handler already rejected repeated proposal execution. A regression verifies both manual and automatic closure after partial settlement.

### COMFI-AUD-15 — An existing vault can block all new pools

[Pool creation](programs/comfi/src/deployer.rs) now initializes only a missing canonical ATA. Pool and member initialization remain one-time. The [localnet regression](scripts/create-test-pool.mjs) with `--operation=next --test-existing-vault` rejects a different owner and creates the pool using its pre-existing vault.

### COMFI-AUD-19 — The testing API delegates local signers to HTTP callers

The [testing console](apps/testing/vite.config.ts) now requires per-session credentials and restricts the backend to the loopback validator. The [request handler](apps/testing/src/backend/console-api.ts) checks the peer, host, origin and credentials before accessing fixtures. Actions require same-origin JSON up to 16 KiB. [HTTP regression tests](apps/testing/test/api.test.ts) verify rejected requests never invoke the backend.

### UA-AUD-01 — Bootstrap identifiers are not bound to their intended initial authority

The previous localnet bootstrap used a caller-selected identifier, so another valid creation could reserve the address associated with that ID. The program now derives the creation ID from the signing wallet, registered authenticator data, and a nonce. The browser can recover a pending legacy credential at the bound address using the original key and credential ID, while retaining the original encrypted record. The localnet regression confirms that independently signed requests sharing a nonce initialize distinct accounts. [UserAccount bootstrap and recovery](programs/user-account/README.md#accounts-and-initial-policy).

## Verification

December 12 on `next-release` — 192 Node tests and 166 Rust tests passed, along with workspace type checks and Anchor release and testing builds. An isolated validator exercised existing vaults, actual eviction escrow in both payout orders and API-issued sponsor transactions. Repeated closure and legacy duration recovery were checked in Rust tests. No live cluster was used.
