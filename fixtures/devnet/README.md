# ComFi Devnet testing fixtures

This directory documents the public configuration for a deliberately isolated
Devnet test deployment. It is for exercising ComFi's on-chain program with a
test token; it is not a production configuration and must never receive real
USDC or mainnet keys.

## Current deployment

| Item | Value |
| --- | --- |
| Cluster | Solana Devnet (`https://api.devnet.solana.com`) |
| Deployed at / Git commit | `2026-12-02` / `54266bc` |
| `comfi` Program ID | `3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP` |
| `comfi` ProgramData account | `CsYDWbbKZRSE7qWZk3kaqxXEn42GNjUxh9uFrzfgEAbQ` |
| `comfi` Deploy slot / binary length | `528722958` / 712,648 bytes (ordinary build) |
| `comfi` Deploy signature | `39s5EuSf9cxgU1XfXa9KNmnd1WxMDtTgrwAFiy9Bp8PDuyHnSxqJ7FD3Q346V9NdW2MB8svDKn2YC4MeTCdZAbRd` |
| `user_account` Program ID | `7FHwv2r8R8avPiqq7ZaAUx3XYozt36F1zFfoNMHZeJ57` |
| `user_account` ProgramData account | `CUMZ49PWraqawPjxdhDAQN372gYWFzEraMWCUrTE6xXo` |
| `user_account` Deploy slot / binary length | `528723086` / 269,952 bytes (`--features testing`) |
| `user_account` Deploy signature | `3c8cTmhqt6SLmpQHinh9RjWxSxuzq8bbvaVCf6d7FABd7ZXJcFYBvHchimr7G7S3BmB582jJHKtJSiGNvTGvVNv6` |
| Upgrade authority | `Cu5th5dsqqZ3hQ1MAfNPjwktgb4ktQ4z7yuD5Yvwu14f` |
| GlobalConfig | `HD17phvDTYUg1a9WvX7qvbm8RLEKGfrhUP3Y6a3GMjtQ` |
| Test mint | `97dPCCAS4ED9tYn4atM2b2tFsRZDqfu19gaMoPXjvqTN` |
| Treasury authority | `Cu5th5dsqqZ3hQ1MAfNPjwktgb4ktQ4z7yuD5Yvwu14f` |
| Treasury token account | `DhRtajueoWx5Uff8EPJFPadZmD4a7kLp9JpkY4dkA72x` |
| Quote authority | `ARUqRS7phiw35GvB3qmFyRhDVv3XSXurFBEbSZkBoZfA` |
| Test pool #3 | `6V52NWaTntr8Dwmf4dopZTDhE6E4ty2MFgfWim3XWwcp` |

[`public.json`](public.json) is the reusable public manifest for this Devnet
fixture set. It contains no key material. The corresponding quote-authority
keypair remains only in the ignored `fixtures/devnet/runtime/` directory.
The listed test pool (#3) is a normal (non-testing-feature) pool with a 10 USDC
initial vault balance and a 1 USDC enrollment fee paid to the treasury, with
verified member pause/unpause transactions recorded in `public.json`.

### Verified Devnet workflows

All localnet testing workflows have been verified against this Devnet deployment:

1. `scripts/user-account/create-single-account.mjs --allow-devnet --negative-tests` — 17/17 negative security checks + on-chain bootstrap (`VwVo5bzx...`, 1,114 bytes, 44,849 CU).
2. `scripts/user-account/test-profile.mjs --allow-devnet` — 9/9 negative checks + account creation (`2QPQRmXV...`) + profile update (`434s7J2v...`).
3. `scripts/user-account/test-pool-contract.mjs --allow-devnet` — pool creation, `SetSpenderLimit` proposal/vote/execution, real cycle rolls, capped withdrawal & spend, sponsored alias + atomic `Leaving` rejection, partial deposit & overfunding cap, and pool closure & refund.
4. `scripts/create-devnet-test-pool.mjs` and `scripts/exercise-devnet-pool-pause.mjs` — persistent test pool #3 creation and pause/unpause roundtrip.

The deployed binary is the normal build. It excludes the development-only
`test_*` instructions. Pool tests can use real, short timing parameters, or the
program may be explicitly upgraded with the `testing` feature for Devnet-only
fast-forward fixtures. Never enable that feature for production.

## Required fixtures before pool testing

1. **Test mint** — a newly created, six-decimal mint under the original SPL
   Token Program (`Tokenkeg...`). This is a Devnet-only test asset, not Circle
   USDC and not Token-2022.
2. **Treasury token account** — the treasury authority's associated token
   account (ATA) for that exact mint. The program sends enrollment fees and
   sponsored-action charges here.
3. **Quote authority** — a separate signing keypair. Its public key is stored
   in `GlobalConfig`; keep its secret key in the sponsor service's private
   configuration.
4. **Test members** — at least two funded Devnet wallets, each with an ATA for
   the test mint. The test-mint authority funds those accounts.

`initialize_global_config` records the administrator, mint, treasury ATA, and
quote-authority public key in the `global` PDA. The mint is effectively pinned
by this initialization: `update_global_config` can change only the treasury
and quote authority. Verify every address before submitting that transaction.

## Public versus private state

Commit only public addresses and transaction signatures. The active Devnet
fixture set is recorded in [`public.json`](public.json); use
[`public.example.json`](public.example.json) only as a schema template for a
separate fixture set. A runtime copy may be written to
`fixtures/devnet/runtime/public.json` during setup, but it is not the canonical
shared manifest.

Do **not** commit or paste any of these:

- deployer, mint-authority, treasury-authority, member, or quote-authority
  keypairs;
- seed phrases or private keys;
- sponsor-service HMAC/signing secrets.

The repository ignores `fixtures/devnet/runtime/` and `*.keypair.json` files in
this directory for that reason.

## Test sequence

1. Confirm the program and its upgrade authority on Devnet.
2. Create the test mint, treasury ATA, quote-authority keypair, and member
   wallets; record their public addresses in the runtime manifest.
3. Initialize `GlobalConfig` exactly once.
4. Mint fixture balances to members, then test `create_pool`, `join_pool`,
   deposits, aliases, pausing, requests, governance, spends, and closure flows.
5. Record transaction signatures and expected account balances in the runtime
   manifest. Treat failed authorization and wrong-mint attempts as negative
   test cases.

Use the isolated localnet workflow for fast iteration. Devnet verifies the
public-cluster deployment and integration behavior; it is not a production
environment.
