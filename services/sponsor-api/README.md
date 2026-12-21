# ComFi sponsor API

The service signs off-chain enrollment and capacity estimates. Members pay for
ordinary actions in SOL. The service never submits their transactions.

`POST /v1/quotes/enrollment` accepts either:

- `{ operation: "join_pool", pool, member, proposedDepositAtomic, createUsdcAta, invitationId? }`
- `{ operation: "increase_member_cap", pool, requestedMemberCap, additionalSponsoredSlots }`

The join quote requires an available sponsored slot plus a qualifying deposit or approved invitation. Both enrollment operations return `{ quote, signature }` over sorted JSON. **On-chain enrollment and capacity quotes are unsupported** until the program implements corresponding verification instructions.

## One-time USDC-reward sponsored enrollment

The pool holds no SOL balance. Sponsored enrollment is a one-time operation that
associates a new member wallet with its sponsoring pool and compensates them
with a fixed USDC reward while the joining member fronts SOL transaction fees
and account setup rent.

1. The pool creator calls `fund_enrollment(slots, reward_usdc)`.
   This initializes an `EnrollmentBudget` PDA (`["enrollment", pool]`) and its
   dedicated USDC token account, depositing `slots × reward_usdc` USDC from the
   creator's USDC account without touching the pool's member vault. Only the
   creator can call `cancel_enrollment` to sweep remaining USDC back and close
   both accounts.
2. The joining member calls `sponsored_join_pool` as the sole signer and SOL
   fee payer, passing the usual join arguments, their canonical USDC ATA
   (created idempotently if absent), and the global one-time association PDA
   `["sponsored_enrollment", user]`. For a vouched pool include the executable
   admission proposal and inviter member account; for an open pool pass null.
3. On success, the joining member's `Member` account and one-time
   `SponsoredEnrollment` association are created, any initial deposit moves to
   the pool vault, one slot is consumed, and `reward_usdc` USDC transfers from
   the budget vault to the member's USDC ATA. Because `SponsoredEnrollment` is
   seeded solely by the member wallet, no wallet can claim an onboarding reward
   twice on the same pool or across multiple pools. Failed joins consume no
   budget or slots.

Run the loopback integration test after the initialization step below with
`node scripts/user-account/test-pool-contract.mjs --enrollment-only --rpc-url=http://127.0.0.1:8899`.

## Run

```sh
npm install
npm test
```

To verify the real transaction on a fresh isolated ComFi validator, set `COMFI_LOCALNET_STATE_DIR` to a fixture directory containing the upgrade authority as `administrator.json`. From the workspace root run:

```sh
node scripts/create-test-pool.mjs --operation=initialize --rpc-url=http://127.0.0.1:8899
node scripts/user-account/test-pool-contract.mjs --enrollment-only --rpc-url=http://127.0.0.1:8899
```

An API host should build a `SponsorQuoteService` with an indexer/finalized-chain-backed `SponsorPolicyRepository`, a production signer, and pricing loaded from the published fee schedule. Re-read finalized pool/member state immediately before issuing; also reconcile issued enrollment sponsorships against confirmed `join_pool` events. Never treat this service's policy snapshot as a substitute for the on-chain checks.
