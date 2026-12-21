# ComFi sponsor API

The service signs off-chain enrollment and capacity estimates. Members pay for
ordinary actions in SOL. The service never submits their transactions.

`POST /v1/quotes/enrollment` accepts either:

- `{ operation: "join_pool", pool, member, proposedDepositAtomic, createUsdcAta, invitationId? }`
- `{ operation: "increase_member_cap", pool, requestedMemberCap, additionalSponsoredSlots }`

The join quote requires an available sponsored slot plus a qualifying deposit or approved invitation. Both enrollment operations return `{ quote, signature }` over sorted JSON. **On-chain enrollment and capacity quotes are unsupported** until the program implements corresponding verification instructions.

## Pool-funded enrollment

The program accepts a co-signed transaction independently of the JSON quote API.
No existing pool account needs resizing.

1. The pool creator calls `fund_enrollment(payer, slots, max_lamports, fee_lamports)`.
   The creator funds a separate SOL account derived from `["enrollment", pool]`
   with rent plus `slots × max_lamports`. Only the creator can call
   `cancel_enrollment` to reclaim the balance and close this account.
2. Build `sponsored_join_pool` with the usual join arguments, the member's
   USDC ATA and the designated payer as transaction fee payer. For a vouched
   pool include the executable admission proposal and its inviter's member
   account. For an open pool pass null for both. The deposit must meet the
   pool minimum. A newly created empty ATA can support a zero deposit.
3. Both wallets sign the same transaction. The payer should verify the fee,
   instructions and current budget before signing. Solana charges fees before
   the program runs, including on failed transactions. A successful join
   reimburses only the designated payer for actual account creation costs
   plus the fixed fee allowance within the per-join maximum. The payer bears
   any additional network fees. Failed joins consume no budget or slots.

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
