# Personal SOL reserve

The web wallet estimates the action fee and account rent before signing.
It keeps a rent-exempt wallet balance and skips conversion when already funded.
For a shortfall, deposit SOL at the displayed wallet address or request a
separate swap. The default cap is 2% of the contribution, adjustable up to 5%.
The default target is 0.002 SOL after the action. Other actions use a separate
1 USDC ceiling and the wallet's associated token account.

## Optional gasless quote endpoint

Set `VITE_RESERVE_QUOTE_URL` to a trusted HTTPS endpoint for the selected
network. Leave it empty for direct funding only. There is no bundled liquidity
provider. Use an independent funded counterparty with an existing USDC
associated token account. Never use pool, deployment or enrollment keys.

After opt-in the browser POSTs JSON with `network`, `wallet`, `source`,
`inputMint`, `outputMint` (literal `SOL`), `blockhash`, `maxInput`, `minOutput`
and `maxOutput`. Addresses are base58. Amounts are unsigned decimal strings
in atomic USDC units or lamports. Price only the requested refill, constrained
by the input ceiling and available liquidity. Return HTTP 204 when unavailable.

Return JSON with `inputMint`, `outputMint`, `destination` (the wallet), `provider`
(the counterparty public key), `input`, `output`, `expiresAt` (Unix milliseconds)
and `signature` (base64). The signature covers the legacy transaction built
by `prepareSwap` in [reserve.ts](src/reserve.ts), using the requested blockhash
and provider as fee payer. The first instruction sends exact native SOL from
provider to wallet. The second transfers exact USDC from source to the
provider's associated token account via SPL TransferChecked with six decimals.
Include provider charges in the quoted price. No other instructions are accepted.

The browser checks expiry before signing and submission. The blockhash limits
on-chain validity, so the provider must honor signed terms until it expires.
The member signs separately. The browser records the signature before broadcast,
checks ambiguous submissions before retrying and refreshes balances before
reviewing the original action. See [the browser fixture](e2e/membership.spec.ts)
for a signed test quote.
