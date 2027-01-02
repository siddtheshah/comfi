# ComFi (Community Finance)

ComFi is a decentralized Community Finance protocol on Solana that enables groups, DAOs, and clubs to pool funds, establish recurring funding cycles, and authorize trusted members with transparent spending allowances from a shared community USDC vault.

All transactions and governance actions are verifiably settled on-chain. ComFi provides an open, trusted alternative to opaque group budgeting and expensive SaaS subscription apps.

---

## Key Features

- **Pooled USDC Vaults**: PDA-governed native USDC vaults secured by Anchor smart contracts.
- **Funding Cycles & Obligations**: Configurable cycle durations and member deposit obligations with transparent voting power.
- **Granular Spend Limits & Justifications**: Authorized spenders can draw up to per-cycle caps or submit one-off withdrawal requests accompanied by publicly inspectable justifications.
- **Democratic Governance** means members vote on spending, configuration, membership and automation changes. A separate closure ballot can proceed during rollover.
- **Fair Settlement & Anti-Cartel Settlement**: Mathematical $O(1)$ cumulative spend-benefit tracking and anti-cartel closure waterfall to protect members upon pool wind-down.
- **Subagent Protocol**: Automated development workflow powered by autonomous subagents coordinating via task claims in [`TASKLIST.md`](./TASKLIST.md).

---

## Workspace Structure

This monorepo is organized into the following packages and services:

| Package | Path | Description |
| :--- | :--- | :--- |
| **`@comfi/web`** | [`apps/web`](./apps/web) | Member web application (React, Vite, TypeScript) for pool exploration, multi-wallet connections, governance voting, and treasury management. |
| **`@comfi/testing`** | [`apps/testing`](./apps/testing) | Localnet fixture simulator and keeper tests. |
| **`@comfi/mcp-server`** | [`extensions/comfi-mcp`](./extensions/comfi-mcp) | Local MCP server for ComFi pools. |
| **`comfi`** | [`programs/comfi`](./programs/comfi) | Anchor smart contract guarding USDC vaults, member accounts, cycles, and governance proposals. |

---

**Pre-mainnet development.** The repository records no mainnet pools. Use fresh, disposable local ledgers for development. **Retained upgrades are blocked.** See the [ADR 0012 release checks](programs/comfi/adrs/0012-verification.md) and [deployment gate](fixtures/adr12/README.md#gate-for-retained-deployments) before considering a migration.

The [existing devnet contracts](fixtures/devnet/README.md) are obsolete. Use a fresh localnet deployment for ADRs 0011 and 0012.

## Installation & Setup

For complete, step-by-step setup instructions—including toolchain prerequisites (Node.js 22+, Rust, Solana CLI, Anchor CLI, WSL2), localnet validator setup, and environment configuration—please see the **[Installation Guide](./INSTALL.md)**.

---

## Withdrawal settlement and rollover

Open **Proposals** to review the effective voting rules, current rollover
phase and proposed changes. The published cycle remains authoritative
until all batches complete. A single budget decision covers all eligible
financial changes, including one-time withdrawals and spender limits.
A capped spend still requires a separate transaction from a funded member.

Open **Treasury** to distinguish an accepted withdrawal from a transfer.
Acceptance reserves the full amount and charges the ending cycle once.
Anyone can settle the recorded destination. A frozen destination can retry
after thawing, including after closure. Only a paid receipt confirms a
transfer. The publishing wallet earns the funded rebate and anyone can
collect it for that wallet. Crankers pay SOL fees and applicable rent.

A closure ballot uses independent chain time. A win queues behind the
one active or already-due boundary at the voting deadline. If no boundary
is owed, finalize to seal immediately. Otherwise any wallet can resume the
rollover or recover the committed state four hours after the vote deadline
if publication has stalled. Notice delays refunds, including eviction
refunds. Accepted withdrawals and earned rebates remain protected.

See the [operator guide](programs/comfi/README.md#rollover-funding-and-proposal-inventory)
and [ADR 0011](programs/comfi/adrs/0011-rollover-liveness.md). Use the
matching program, IDL and clients on a fresh development ledger.

## Pool automations

In **Automations**, select a registered deployer and configure a dedicated instance for the pool. **Propose installation** prepares the instance and its specification for governance. Once active, the instance can be selected under **Proposals → Create Proposal → SetSpenderLimit**. A grant accepted in the rollover budget applies in the next cycle. A replacement grant preserves spending already recorded for its effective cycle.

A provider signs a withdrawal request. A funded member can execute a capped withdrawal to the automation’s own USDC account. A direct merchant payment requires an `ApproveWithdrawal` vote and a separate settlement after budget acceptance. Providers handle scheduling, fulfillment, internal keeper selection and provider-funded rewards separately. The automation gains no membership or voting rights.

The app’s **Automations** (`Automation deployers`) page allows service providers to initialize an on-chain `AutomationDeployer` factory (`programs/reference-automations` for weekly tennis court rentals and charity receipt rewards, or any custom provider program) and register `RegisteredAutomationDeployer` in ComFi’s catalog without baking in pool-specific configuration. Download the [ComFi automation skill](skills/comfi-automation/SKILL.md) from that page for the provider wire specification and per-pool configuration reference.

Each provider implements the on-chain `AutomationDeployerHeader` and `AutomationHeader` wire contract (`programs/comfi/src/automation.rs`) under its own Solana program and registers a client adapter in `AutomationDeployerFactory`. [Adapters and samples](apps/web/src/automation-deployers.ts) · [Reference provider program](programs/reference-automations/src/lib.rs) · [ADR 0007](programs/comfi/adrs/0007-pool-service-automations.md)

Run `bash scripts/adr11-localnet.sh automation` for the full cross-program lifecycle or add `--provider-failure` to exercise a reverting provider. Both use fresh local validators. See the [ADR 0011 verification guide](programs/comfi/adrs/0011-verification.md) for builds and the other scenarios.

## Development tools

Run `npm run localnet:setup` and use the frontend command it prints. In
`/?dev=true`, open **Chain inspector** to check the ComFi program and global
config, inspect rollover progress and withdrawal accounts, and read transaction fees, payers and logs on the
selected network. Use **My pools** and the pool tabs for balances, membership,
proposals, and treasury activity. Run `npm run keeper:crank` to roll eligible
Localnet cycles.

## Testing & Verification

Always run test suites before committing changes:

- **Unit Tests**:
  ```shell
  npm test
  ```
  *Executes test suites across `@comfi/web`, `@comfi/testing`, and `@comfi/mcp-server`.*

- **Type Checking**:
  ```shell
  npm run typecheck
  ```
  *Strict TypeScript verification across `@comfi/web`, `@comfi/testing`, and `@comfi/mcp-server`.*

- **End-to-End Tests**:
  ```shell
  npm run test:e2e
  ```
  *Runs Playwright E2E suites validating wallet connection, pool inspections, proposals, and requests.*

- **Devnet Fixtures**: See [`fixtures/devnet/README.md`](./fixtures/devnet/README.md) for public Devnet deployment details and test fixture configurations.

---

## Subagents & Development Protocol

Autonomous agents contributing to this repository operate under the **Two-Commit Execution Model** defined in **[`AGENTS.md`](./AGENTS.md)**:

1. **Claim Task**: Subagents inspect **[`TASKLIST.md`](./TASKLIST.md)**, assign their identifier and an ISO-8601 deadline, and commit the claim as Commit 1.
2. **Execute & Complete**: Subagents implement the task, ensure `npm test` and `npm run typecheck` pass, update the task to completed (`- [x]`), commit the work as Commit 2, and terminate.

---

## Security & Community Vigilance

- **Audit & Remediation**: See the [Security Vulnerability & Audit Tracker](programs/comfi/README.md#security-vulnerability--audit-tracker) in `programs/comfi` for resolved and tracked findings.
- **On-Chain Transparency**: While all transactions and justifications are immutably recorded on-chain, community members must actively review spending history and exercise their voting rights. ComFi is a transparent financial companion to community chats, not a substitute for human communication.

### ComFi browser wallet

On localnet, open **User account** to create a wallet. Choose a unique password
of at least 12 characters, separate from the profile passcode. Download the
encrypted wallet before funding it. Verify the backup in a fresh browser
profile by opening **ComFi Wallet → In-Browser Wallet**, pasting the file's
JSON in **Private key**, entering its password twice and checking the address.
Keep the wallet backup, its password and the separate profile backup safe.
Losing all copies or forgetting the password can permanently prevent access.

- A pre-existing plaintext key stays untouched until you choose **Encrypt wallet**.
  A legacy Base58 key or JSON byte array can also be imported. Encryption
  cannot revoke earlier copies. Treat previously exposed keys as compromised.
- Reloading, leaving the page, disconnecting or five minutes without a key press
  or pointer press locks the signer. Use **Lock wallet** before stepping away.
  Each tab unlocks separately. A changed wallet record invalidates other sessions.
- Verify the network, payer and action at each signing prompt. Unlocking and
  importing grant no agent authority. Only public addresses and signed
  transactions belong in RPC requests. Never share keys, backups or passwords
  with an agent, support chat or analytics service.

The v1 record uses Web Crypto PBKDF2-SHA-256 with 600,000 iterations and a
random 16-byte salt, then AES-256-GCM with a fresh 12-byte IV per encryption.
See [OWASP on PBKDF2](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#pbkdf2)
and [Web Crypto IV requirements](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams).
Pending setup details are encrypted locally. The portable backup contains
the wallet key only. Resume interrupted setup in the original browser profile.

Anyone who copies the record can try passwords offline. A compromised origin,
injected script, privileged extension, hostile clipboard manager or malware
can capture typed secrets or manipulate signing prompts. Use a trusted browser
profile with minimal extensions and verify the site origin. Locking releases
application references to keys. JavaScript cannot guarantee memory erasure
or protect against an already compromised device.

### Phantom browser wallet

Open **ComFi Wallet → Phantom → Connect Phantom** and approve the extension's
connection request. ComFi uses Phantom's dedicated `window.phantom.solana`
provider when available, falling back to `window.solana` only if `isPhantom` is
true. Account changes and extension disconnects update the app automatically;
rejecting a request displays an error and leaves the wallet disconnected.

In development mode, use **Settings → Developer Settings → Change Network** in Phantom
(or **Testnet Mode**, depending on the extension version) to match that network.
For localnet, configure a custom RPC if your Phantom version supports it;
otherwise select the ComFi in-browser wallet. ComFi cannot switch or verify the
extension's selected network. This integration connects your public identity;
the current pool creation and initialization endpoints still require the mock
wallet and use the local development signer.

Provider API references: [Detecting Phantom](https://docs.phantom.com/solana/detecting-the-provider)
and [connection lifecycle](https://docs.phantom.com/solana/establishing-a-connection).

### Switching Solana networks

The default web view uses Mainnet. Set `VITE_MAINNET_RPC` and
`VITE_MAINNET_PROGRAM_ID` when building the app to include its public deployment
configuration. Until both values are set, the default URL displays a deployment
error.

Open `/?dev=true` to use the **Localnet / Devnet** selector. **RPC settings**
lets you override the selected network's HTTP(S) endpoint for the current
session. Each network keeps its own endpoint. The health indicator checks
`getHealth` immediately and every 30 seconds. The mock deployment actions and
test USDC faucet require the Vite server and its configured loopback Localnet RPC.

Run `npm run localnet:setup` and copy the frontend command it prints to load
the validator RPC and ComFi program address. To configure development manually,
set `VITE_PROGRAM_ID` as a shared program address, or set
`VITE_LOCALNET_PROGRAM_ID` and `VITE_DEVNET_PROGRAM_ID` independently.
`VITE_LOCALNET_RPC` and `VITE_DEVNET_RPC` override the default RPCs.
`VITE_SOLANA_RPC` takes precedence for the initial network. Set
`VITE_SOLANA_NETWORK` to select the initial network when using a custom RPC.
Changing ComFi's network does not change Phantom or Backpack's extension
settings; match the network there before signing. On-chain pool views reset
when switching networks so an old network's response cannot replace current data.

### User accounts with a browser passcode

The **User account** sidebar view creates a standalone on-chain identity with
your selected base wallet and a passcode-encrypted browser authenticator. You
can then submit a test transaction that updates the account's profile reference.
This currently runs on localnet only; the mock wallet is unsupported.

Run `npm run user-account:localnet`, then run the web app command it prints in
another terminal. Select a base wallet, fund it
with test SOL, and create your account with a passcode. See the
[UserAccount guide](programs/user-account/README.md#create-and-update-from-the-browser)
for setup, storage, authorization, and live browser tests.

To use a linked UserAccount during pool setup, run
`npm run localnet:accounts-and-pools` and start the app with the complete Vite
command it prints, including the temporary fixture directory. Create your UserAccount, fund the same base wallet with test
USDC in the wallet manager, and select **Start a pool**. The selected wallet
signs and pays the deposit, enrollment fee, SOL fees, and rent. Membership is
read from its confirmed Member account. Run `npm run test:e2e:pool-setup` for
an isolated build, deployment of both programs, and the live browser workflow.

### Member invitations

Share an invitation URL with the recipient. They can connect a wallet or enter
a Solana address from another browser. The invitation accepts one address.
For invite-vouched pools, ComFi checks for submissions every 10 seconds while
the inviter's wallet is connected on the original cluster. ComFi Wallet signs
the proposal under the authorization given when creating the link. Phantom and
Backpack may prompt the inviter to approve. If the inviter is offline, the
submission waits until they reconnect. Members vote and finalize in Governance.
The Invitations tab shows the proposal's on-chain status and offers execution
after it passes and the delay elapses. Recipients for open pools join directly.

Vite serves the invitation relay in development and preview. For a deployed
frontend, run the relay and forward same-origin `POST /api/invitations` to it.
Use a persistent volume for its SQLite file and configure `COMFI_INVITATION_DB`
with that file path. The relay listens on `127.0.0.1:8787` by default.
`COMFI_INVITATION_PORT` overrides its port. Start it with
`npm run serve:invitations --workspace=@comfi/web`. The inviter's tracking
credentials are stored in the browser that created the invitation. Links
created before the relay was available need to be recreated.
