# ComFi sponsor API

Framework-independent TypeScript quote issuer for the ComFi Solana program. It issues short-lived, signed quotes; it does **not** submit transactions, custody a user key, or decide final eligibility. The Anchor program remains authoritative and must re-check every field in the signed quote atomically.

## Contract

`POST /v1/quotes/actions` accepts `{ pool, member, action, actionDigest }` and returns a flattened `sponsored_action` quote: `quoteId`, `pool`, `member`, `action`, `chargeUsdc`, `expiresAt`, and `signature` are all top-level fields (along with the other signed verification fields). `chargeUsdc` is a decimal string in native atomic units. `actionDigest` is the SHA-256 hash of canonical typed instruction arguments; arbitrary serialized transaction data is intentionally excluded. The quote binds the pool, member, action, digest, treasury, exact charge, program ID, authority, and expiry.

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

## Sponsored alias v1

Use `Ed25519QuoteSigner` with the 32-byte seed for `GlobalConfig.quote_authority` on the server. The detached signature uses base64url. The HMAC signer only supports local development. The v1 program and client must be upgraded together. Reissue any outstanding legacy quotes.

`canonicalQuote` encodes the same 210 bytes as Anchor's `SponsorQuote`, in field order. Public keys are raw 32-byte values and integers use little-endian encoding.

1. Version (u8, 1), ComFi program ID, SHA-256 of the UTF-8 quote ID.
2. Pool PDA, member PDA, action (u8, 0 for `set_alias`), SHA-256 of the 32-byte alias hash followed by the 32-byte encryption key.
3. Charge in atomic USDC (u64), expiry in Unix seconds rounded down (i64), treasury token account.

`issuedAt` is display metadata. The immediately preceding Ed25519 instruction identifies the authority. For Node clients, compute `aliasActionDigest(aliasHash, encryptionPublicKey)` before requesting the quote. Pass the flattened response to `buildSponsoredAliasTransaction(response, { programId, quoteAuthority, memberWallet, vault }, aliasHash, encryptionPublicKey)` using independently trusted account addresses. Review the pool, charge and expiry before signing with the member wallet. Supply a fee payer and recent blockhash as usual.

## Run

```sh
npm install
npm test
```

To verify the real transaction on a fresh isolated ComFi validator, set `COMFI_LOCALNET_STATE_DIR` to a fixture directory containing the upgrade authority as `administrator.json`. From the workspace root run:

```sh
npm run build --workspace=@comfi/sponsor-api
node scripts/create-test-pool.mjs --operation=initialize --rpc-url=http://127.0.0.1:8899
node scripts/user-account/test-pool-contract.mjs --sponsor-only --rpc-url=http://127.0.0.1:8899
```

An API host should build a `SponsorQuoteService` with an indexer/finalized-chain-backed `SponsorPolicyRepository`, a production signer, and pricing loaded from the published fee schedule. Re-read finalized pool/member state immediately before issuing; also reconcile issued enrollment sponsorships against confirmed `join_pool` events. Never treat this service's policy snapshot as a substitute for the on-chain checks.
