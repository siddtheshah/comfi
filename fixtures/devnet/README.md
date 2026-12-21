# Obsolete ComFi devnet contracts

The ComFi and UserAccount deployments below are archived. The current clients
require fresh fixtures. Do not reuse these deployments or migrate their accounts.
[public.json](public.json) preserves the historical addresses and transactions.

## Archived deployment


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

The listed test pool (#3) is a normal (non-testing-feature) pool with a 10 USDC
initial vault balance and a 1 USDC enrollment fee paid to the treasury, with
verified member pause/unpause transactions recorded in `public.json`.

### Historical verification

The previous version passed these checks:

1. `scripts/user-account/create-single-account.mjs --allow-devnet --negative-tests` — 17/17 negative security checks + on-chain bootstrap (`VwVo5bzx...`, 1,114 bytes, 44,849 CU).
2. `scripts/user-account/test-profile.mjs --allow-devnet` — 9/9 negative checks + account creation (`2QPQRmXV...`) + profile update (`434s7J2v...`).
3. `scripts/user-account/test-pool-contract.mjs --allow-devnet` — pool creation, `SetSpenderLimit` proposal/vote/execution, real cycle rolls, capped withdrawal & spend, sponsored alias + atomic `Leaving` rejection, partial deposit & overfunding cap, and pool closure & refund.
4. `scripts/create-devnet-test-pool.mjs` and `scripts/exercise-devnet-pool-pause.mjs` — persistent test pool #3 creation and pause/unpause roundtrip.
