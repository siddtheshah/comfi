# Standalone UserAccount bootstrap

This implements a **localnet-only slice** of ADRs [0005](../comfi/adrs/0005-user-accounts-wallet-authority-and-social-verification.md) and [0006](../comfi/adrs/0006-passkey-user-account-administration-and-withdrawal-tickets.md): a separate `user_account` Anchor program that atomically creates a stable identity, its initial wallet link, and its initial authenticator link. The ComFi UI can create an account and submit a profile-reference update using a browser passcode-protected software authenticator. It neither calls nor deploys the ComFi pool program.

Creation requires the initial wallet's Solana transaction signature, an explicit fee payer's signature, validated ES256 enrollment data, and a P-256 possession assertion. The fee payer may differ from the wallet and gains no account permissions. Sequence zero is consumed by successful creation; an existing UserAccount cannot be recreated. No account-closing or authority-reset instructions exist.

## Run

From the repository root, install Node dependencies with `npm ci`. The scripts bootstrap the pinned Rust, Solana 3.1.10, and Anchor 1.1.2 tools into the existing ignored `.localnet-tools` cache.

```sh
# Fast client, mock, input-validation and signature tests (included in npm test).
npm run test:user-account

# Build, start an isolated validator, deploy just the account creator,
# check artifact identity and query the deployed program.
npm run user-account:test-deploy

# Same deployment plus one successful sponsored account creation and
# explicit failed creations/replay checks with on-chain state assertions.
npm run user-account:test-workflow

# Build without the testing feature and verify creation is rejected atomically.
npm run user-account:test-production
```

Deployment tests use loopback RPC port **18899**, WebSocket 18900, faucet 18901, and validator ports 19000–19030. `USER_ACCOUNT_RPC_PORT` may override the RPC port. They refuse to replace an existing validator, create a temporary ledger/payer, and stop their own validator on exit. Successful tests remove the temporary files; failures retain a validator log and print its path. They do not initialize USDC, pools, or global ComFi configuration. `anchor build --program-name user_account` selects this program explicitly. The existing pool localnet setup selects `comfi` explicitly so adding a second workspace program does not change what that script deploys.

For a separately running local validator with this **testing** binary already deployed:

```sh
npm run user-account:create -- --rpc-url=http://127.0.0.1:8899 --payer=/path/to/localnet-payer.json --negative-tests
```

The payer must already hold local SOL. The workflow generates a disposable unfunded wallet and passkey in memory, prints only public addresses and a transaction signature, and verifies all accounts against the generated input. It does not persist their private keys: the resulting identity is a disposable test fixture, not an account for continued use. Loopback URL validation is a test-script guard, not proof of the remote cluster's genesis.

## Accounts and initial policy

| Account | Seeds | Bootstrap state |
| --- | --- | --- |
| `UserAccount` | `user`, immutable 32-byte creation ID | Version 1; one wallet/passkey; authority and wallet-link revisions 0; next sequence 1; empty profile reference |
| `WalletLink` | `wallet`, UserAccount, wallet public key | Active initial wallet, no primary role |
| `PasskeyLink` | `passkey`, UserAccount, SHA-256(credential ID) | Active compressed P-256 public key |

Links are separate fixed-size accounts with reserved limits of eight wallets and eight passkeys. Creation initializes one of each. The testing program can add up to seven more wallets. The program computes the creation ID as SHA-256 over `comfi:user-account:id:v2`, a zero byte, the signing wallet public key, a 32-byte nonce, and the canonical 164-byte registration authenticator data. Two creations that share a nonce but use different wallets or authenticator registrations derive separate addresses. The stored ID remains the PDA seed for later operations, including after future changes to wallet or passkey links. Previously created accounts still use their original stored IDs.

## Create and update from the browser

```sh
# Keep the standalone testing validator running on 127.0.0.1:18899.
npm run user-account:localnet

# In a second terminal, run the web app command printed by the setup script.
```

Open **User account** in the sidebar. Select **Create ComFi wallet** and **Download wallet key** before funding, select **Use ComFi base wallet** for an existing key, or connect Phantom/Backpack through **ComFi Wallet**. Keep the downloaded wallet key private and offline. It is unencrypted and separate from the encrypted profile backup. Fund the base wallet with local SOL for transaction fees and account rent. The mock identity cannot create or update a UserAccount.

Choose and confirm a browser passcode of 8–128 characters, then select **Create UserAccount**. Verify the network, profile, wallet and payer before selecting **Approve profile link**. The UI verifies the resulting account and both active links from confirmed chain state. Enter a profile label and your passcode, then select **Send test update**. This writes `SHA-256(UTF-8(label))` to the existing `profile_reference` field and increments `next_sequence`. The UI displays the account address, reference, sequence, and confirmed transaction signature. After reloading, choose the same base wallet and **Load account** with your passcode.

The browser generates a random P-256 signing key and encrypts its private JWK, credential ID, creation nonce, and stable user ID with AES-256-GCM. A random 16-byte salt, random 12-byte IV, and PBKDF2-SHA-256 with 600,000 iterations protect the encrypted record. Authenticated associated data binds it to the program, localnet genesis hash, and exact base-wallet address. Only the encrypted record is saved to localStorage. The passcode is cleared after each action, and decrypted keys are scoped to the action.

The encrypted credential is saved **before** submission. A rejected transaction or uncertain confirmation retains it, so retrying uses the same identity. Existing chain state is checked before retrying creation. Corrupt credentials and wrong passcodes produce errors without replacement. Download the encrypted backup and keep the passcode. In a browser without a saved credential, use **Restore encrypted backup** with the same base wallet/localnet, then load it with its passcode. Restore validates the record and its context and never overwrites an existing credential. There is no passcode reset, credential rotation, or hardware recovery in this slice. A validator reset has a new genesis and therefore a separate account-storage namespace.

For a saved credential in the old format, **Load account** first checks the original address and its links. If the old account is absent or belongs to a different credential, **Recover with saved key** derives a bound address using the saved authenticator and original ID as the nonce. The browser retains the original encrypted record inside the updated backup and saves the bound credential before requesting a wallet signature. Restoring a pre-recovery backup derives the same bound address and can load an account already recovered there.

This authenticator uses the localnet fixture's exact P-256 proof format. Its WebAuthn-shaped data is software-generated: it does **not** establish a real WebAuthn ceremony, browser-origin verification, hardware possession, or device-level UV. It remains gated by the contract's `testing` feature and the UI's loopback/localnet restriction.

### Wallet setup and linking

The [browser client](../../apps/web/src/user-account.ts) exposes
`authorizeProfileWallet` for the onboarding UI. Supply the intended profile
address, network, wallet address, operation and wallet choice. Show those
values and the payer before approval. Connecting, switching and restoring
wallets must never invoke this action. Require `link-external` consent for a
specific external wallet. For a new app wallet, `create-app-wallet` approval
includes attaching it to the chosen profile. Keep the same backed-up wallet
and encrypted authenticator through retries.

For an existing profile, load it with the original base wallet, select
the wallet to add and choose **Review wallet link**. If interrupted, use
**Resume ComFi wallet** with that same profile. See the
[localnet checks](../comfi/adrs/0012-verification.md).

Creation uses the initial wallet as fee payer and creates the first link
atomically. To add a wallet, the client uses an existing linked wallet as
payer and requires both wallet signatures on the same transaction. The
submission callback must review the transaction, collect all signatures
and confirm it. Only confirmed account and active link readback establishes
success. A retry checks for the exact target association before requesting
another signature. A missing existing profile never triggers creation.
No wallet private key is included in a profile, link or instruction.

The localnet testing instruction `link_wallet` verifies a registered passkey
with the same RP, flags and native verifier as profile updates. Its challenge
is SHA-256 of the following concatenated fields, in order.

1. ASCII `comfi:user-account:link-wallet:v1` and one zero byte.
2. Program ID and SHA-256 of `comfi:standalone:localnet:v1`.
3. UserAccount, linked signer, new signer and rent payer public keys, then
   the credential ID hash. Each field is 32 bytes.
4. Current authority revision and next sequence as little-endian u64, then
   expiry as little-endian i64 Unix seconds.

The program increments both revisions, wallet count and sequence once,
without changing profile contents or pool authority. The isolated
`npm run user-account:test-workflow` covers wallet signatures, wrong
accounts, substituted wallets, expiry, replay, recovery after lost
confirmation, app-wallet links and the eight-wallet limit.

### Profile update authorization

`update_profile` requires a signing wallet whose active WalletLink belongs to the UserAccount, an active PasskeyLink for the same account, and an immediately preceding native P-256 proof. Its canonical approval concatenates `comfi:user-account:update-profile:v1\0`, program ID, the test cluster-domain hash, UserAccount, signing wallet, credential hash, new profile reference, authority revision (`u64`), next sequence (`u64`), and expiry (`i64`). Numbers are little-endian. The WebAuthn-shaped client-data challenge is the SHA-256 of that payload. The program validates expiry, sequence, exact client data, RP hash, flags, and proof before updating anything. Successful updates consume one sequence; replayed, substituted, or unauthorized updates leave state unchanged.

```sh
# With the standalone validator running, test browser creation, reload,
# wrong passcode, and update without mocking account transactions:
npm run test:e2e:user-account

# If needed, select an installed compatible Chromium:
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:e2e:user-account
```

`npm run user-account:test-workflow` now also exercises the browser cryptographic client against the deployed program, including nine rejected update/replay cases. Transaction confirmation uses HTTP status polling, so localnet testing does not require WebSocket forwarding.

The narrow **test enrollment policy v1** uses RP ID `localhost`, origin `http://localhost:5173`, ES256/P-256, `attestation: none` semantics, UV and UP, a 32-byte credential ID, zero AAGUID and registration counter, canonical COSE EC2 encoding, and no extensions/backup flags. The program validates the actual curve point, RP hash, flags, CBOR key type/algorithm/curve, and credential length. This makes no device-provenance or hardware-bound claim. Nonzero registration counters, different credential-ID lengths, synced-credential flags, extensions, and arbitrary browser client-data encodings are deliberately unsupported by this first mock fixture.

Client data must be exactly UTF-8 JSON in this order, without whitespace:

```json
{"type":"webauthn.get","challenge":"<unpadded-base64url-32-byte-hash>","origin":"http://localhost:5173","crossOrigin":false}
```

`webauthn.create` uses the same encoding with a distinct type and enrollment challenge. The program constructs this registration client data itself; the possession assertion commits to its hash and the enrollment authenticator bytes. The mock generates both enrollment data and the corresponding assertion. This is **not a complete browser registration adapter**; a later adapter must supply validated browser registration responses under its own explicit policy rather than accept arbitrary client metadata.

The runtime's native `Secp256r1SigVerify1111111111111111111111111` precompile verifies a low-S, 64-byte P1363 signature over `authenticatorData || SHA-256(clientDataJSON)` using the compressed key. The account program requires an immediately preceding, single-signature, self-contained verification instruction, checks its key/message against the actual enrollment and assertion, and rejects cross-instruction offsets. A backend MFA statement cannot satisfy these checks. The workflow measures the signed serialized transaction against Solana's 1232-byte packet limit and executes on the pinned validator; this validates the initial mock policy's verifier and compute feasibility only.

## Canonical approval encoding

All integers are little-endian, amounts/timestamps use explicit units, and all hashes are SHA-256. Concatenate these fields in order:

1. UTF-8 `comfi:user-account:create:v2` followed by a zero byte.
2. Program public key (32 bytes).
3. Hash of UTF-8 `comfi:standalone:localnet:v1` (32 bytes): an explicit test cluster domain.
4. UserAccount, signing wallet, fee payer public keys (32 bytes each).
5. Creation nonce (32 bytes), compressed credential key (33 bytes), hash of credential ID (32 bytes).
6. RP ID hash and origin hash (32 bytes each).
7. Enrollment policy version (`u16`, 1), authority revision (`u64`, 0), bootstrap sequence (`u64`, 0), expiry (`i64`, Unix seconds).

The registration challenge is SHA-256 of this payload. The possession challenge is SHA-256 of `comfi:user-account:possession:v1\0 || payload || SHA-256(registrationAuthenticatorData) || SHA-256(registrationClientDataJSON)`. The program reconstructs every field from actual accounts and arguments. The assertion's exact client data contains this challenge. Approval expiry must be strictly future and at most 300 seconds after on-chain time. Signature counters are not used for replay protection.

The fixed test cluster domain is not an on-chain genesis check. **Never deploy the testing binary or public localnet program keypair to a funded/public cluster.** The ordinary build rejects bootstrap with `LocalnetOnly`; production origins, cluster binding and enrollment remain unresolved. There is no runtime switch or mock-success flag that bypasses signature verification.

## Follow-up scope

Pool setup discovers the selected base wallet's active on-chain UserAccount links,
submits pool creation with that wallet, and verifies its resulting Member account.
The wallet remains the contract's pool authority. A UserAccount link alone grants
no membership; switching wallets requires a Member account for the new wallet.
Pending deployment receipts contain public transaction details and survive reloads
so an uncertain confirmation can be checked before another deployment is approved.

Run `npm run localnet:accounts-and-pools` for an isolated validator with both
programs and an initialized deployment mint. Start the app with the complete
printed Vite command so its faucet uses the same temporary mint authority,
create a UserAccount, mint test USDC from the wallet manager, then select
**Start a pool**. The form shows the funding wallet, initial deposit, 1 USDC
enrollment fee, and pool settings before approval. `npm run test:e2e:pool-setup`
builds and deploys both programs and exercises account creation, funding, pool
creation, payment accounting, reload, and wallet membership changes in a browser.
It also runs the account bootstrap/profile negative cases. The runner uses a
temporary fixture directory and stops its own validator afterward. Where needed,
set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to your Chromium executable.

Wallet removal, additional passkey enrollment and passkey removal,
SIWS/SAS service consent, real WebAuthn browser enrollment, withdrawal tickets,
and UserAccount-based contract pool authorization remain follow-up work. This
integration does not claim ADR 0006 protection for pool payment paths. The full
ADRs remain Proposed. Production policy, broader enrollment support and lifecycle
invariants must be implemented and verified before enabling production account
operations.

## Verification

Pool setup verified on 2026-10-26: 129 Node tests, 108 Rust tests, workspace
typechecks and web build, 29 browser regressions, and the real localnet
account-to-pool browser flow passed. Both program IDs matched source, Anchor
configuration, deployment keypairs, and generated IDLs; both binaries deployed
with the expected upgradeable loader. Tests verified wallet/vault payment
balances, membership after reload and wallet switching, 17 rejected bootstrap
cases, nine rejected profile cases, and ordinary-build bootstrap rejection.
The ordinary ComFi binary also passed proposal voting, two real cycle rolls,
spender-limit execution, and three rejection/rollback checks after moving the
large ExecuteSpenderLimit accounts off the SBF stack. The final ordinary and
testing builds had no stack-overflow diagnostic. All deployments were localnet
only. Independent read-only review: APPROVED. Existing Anchor macro-configuration
and Vite bundle-size warnings remain.

UI extension verified locally on 2026-10-13: 121 Node tests, six Rust tests, workspace typechecks and web build, 27 browser regression tests, and one real localnet browser flow covering creation, reload, wrong-passcode rejection, profile update/readback, backup restore, and mismatched-backup-context rejection. The isolated workflow passed 17 rejected bootstrap cases and nine rejected profile update/replay cases. The ordinary build still rejects bootstrap atomically. Independent review approved the implementation. Chromium was selected with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium` in this environment; the downloaded headless shell did not render text or accept typing reliably. Anchor's existing macro configuration warnings and Vite's bundle-size warning remain non-fatal.

Verified locally on 2026-10-04 with the pinned Solana/Anchor tools: 115 Node tests, five Rust tests, workspace typechecks, isolated deployment, successful sponsored creation, 17 rejected creation/replay cases, and ordinary-build LocalnetOnly rejection. The successful signed transaction was 1114 bytes and consumed 43319 compute units. Anchor emits the existing macro-generated unexpected-configuration warnings; build and IDL generation completed successfully. These results cover the mock enrollment/bootstrap policy only.
