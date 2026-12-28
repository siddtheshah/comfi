# ComFi (Community Finance)

ComFi is a decentralized Community Finance protocol on Solana that enables groups, DAOs, and clubs to pool funds, establish recurring funding cycles, and authorize trusted members with transparent spending allowances from a shared community USDC vault.

All transactions and governance actions are verifiably settled on-chain. ComFi provides an open, trusted alternative to opaque group budgeting and expensive SaaS subscription apps.

---

## Key Features

- **Pooled USDC Vaults**: PDA-governed native USDC vaults secured by Anchor smart contracts.
- **Funding Cycles & Obligations**: Configurable cycle durations and member deposit obligations with transparent voting power.
- **Granular Spend Limits & Justifications**: Authorized spenders can draw up to per-cycle caps or submit one-off withdrawal requests accompanied by publicly inspectable justifications.
- **Democratic Governance**: Six distinct proposal types (`SetSpenderLimit`, `ApproveWithdrawal`, `ConfigurationModification`, `ClosePool`, `EvictMember`, `AdmitMember`) with quorum enforcement and execution timelocks.
- **Fair Settlement & Anti-Cartel Settlement**: Mathematical $O(1)$ cumulative spend-benefit tracking and anti-cartel closure waterfall to protect members upon pool wind-down.
- **Subagent Protocol**: Automated development workflow powered by autonomous subagents coordinating via task claims in [`TASKLIST.md`](./TASKLIST.md).

---

## Workspace Structure

This monorepo is organized into the following packages and services:

| Package | Path | Description |
| :--- | :--- | :--- |
| **`@comfi/web`** | [`apps/web`](./apps/web) | Member web application (React, Vite, TypeScript) for pool exploration, multi-wallet connections, governance voting, and treasury management. |
| **`@comfi/testing`** | [`apps/testing`](./apps/testing) | Localnet fixture simulator and keeper tests. |
| **`@comfi/sponsor-api`** | [`services/sponsor-api`](./services/sponsor-api) | Off-chain enrollment and capacity quotes. Member actions are wallet-funded. |
| **`comfi`** | [`programs/comfi`](./programs/comfi) | Anchor smart contract guarding USDC vaults, member accounts, cycles, and governance proposals. |

---

**Pre-mainnet development.** No ComFi pools have been deployed on mainnet. Use fresh deployments and regenerate localnet or devnet fixtures when pool account layouts change. ADR 0010 requires no pool migrations or legacy layout support. See [ADR 0010 rollout](programs/comfi/adrs/0010-pool-rebate-eligibility.md#rollover-storage-and-rollout).

The [existing devnet contracts](fixtures/devnet/README.md) are obsolete. Use a fresh localnet deployment for ADR 0008.

## Installation & Setup

For complete, step-by-step setup instructions—including toolchain prerequisites (Node.js 22+, Rust, Solana CLI, Anchor CLI, WSL2), localnet validator setup, and environment configuration—please see the **[Installation Guide](./INSTALL.md)**.

---

## Withdrawal settlement and rollover

An approved one-time withdrawal waits for the first eligible rollover after **both** the timelock and cycle delay. The initiator pays to submit the request and each voter pays to vote. The recipient receives the full approved amount without a second requester signature or a settlement fee. A capped spend remains a separate transaction submitted by a funded member.

Open **Proposals** for the current phase, operation estimate, USDC rate and cycle cap. The program reserves a rebate only if the entire amount fits after withdrawals. Any wallet may resume a batch. Each cranker pays SOL transaction fees and any account rent, and only the wallet completing rollover can receive the pool's USDC rebate. Check the last completed cycle for the confirmed amount, including zero.

Open **Treasury** for receipts and unpaid attempts. **Check SOL fees and receipts** looks up the latest 30 transactions involving the request and separates request rent and transaction fees from rollover costs. If due withdrawals collectively exceed spendable funds, none is paid. A verified failure opens a fresh vote with zero prior votes when the pool continues. Follow the replacement link for its current tally. An interrupted transaction can be retried against confirmed progress. A closing pool records failures without creating successor votes.

See [ADR 0010](programs/comfi/adrs/0010-pool-rebate-eligibility.md) and the [program account and phase guide](programs/comfi/README.md#rollover-funding-and-proposal-inventory). Use fresh development pools with the matching program, IDL and clients.

## Pool automations

In **Automations**, select a registered deployer and configure a dedicated instance for the pool. **Propose installation** prepares the instance and its specification for governance. Once active, the instance can be selected under **Proposals → Create Proposal → SetSpenderLimit**. A standalone grant applies in the current cycle. A grant executed at rollover applies in the next cycle. A replacement grant preserves spending already recorded for its effective cycle.

A provider signs a withdrawal request. A funded member can execute a capped withdrawal to the automation’s own USDC account. A direct merchant payment requires an `ApproveWithdrawal` vote and settles at rollover. Providers handle scheduling, fulfillment, internal keeper selection and provider-funded rewards separately. The automation gains no membership or voting rights.

The app’s **Automations** (`Automation deployers`) page allows service providers to initialize an on-chain `AutomationDeployer` factory (`programs/reference-automations` for weekly tennis court rentals and charity receipt rewards, or any custom provider program) and register `RegisteredAutomationDeployer` in ComFi’s catalog without baking in pool-specific configuration. Download the [ComFi automation skill](skills/comfi-automation/SKILL.md) from that page for the provider wire specification and per-pool configuration reference.

Each provider implements the on-chain `AutomationDeployerHeader` and `AutomationHeader` wire contract (`programs/comfi/src/automation.rs`) under its own Solana program and registers a client adapter in `AutomationDeployerFactory`. [Adapters and samples](apps/web/src/automation-deployers.ts) · [Reference provider program](programs/reference-automations/src/lib.rs) · [ADR 0007](programs/comfi/adrs/0007-pool-service-automations.md)

To verify the full cross-program lifecycle on localnet—including deployer creation, per-pool instance deployment, deployment checks, USDC settlement, automation-originated `InvokeAutomation` proposals, and `UninstallAutomation`—run `npm run localnet:setup`, create a fresh cycle-zero pool with `npm run localnet:create-test-pool` (or `node scripts/create-test-pool.mjs --operation=next`), and run `node scripts/verify-automation-localnet.mjs`.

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
  *Executes test suites across `@comfi/testing` and `@comfi/sponsor-api`.*

- **Type Checking**:
  ```shell
  npm run typecheck
  ```
  *Strict TypeScript verification across `@comfi/web`, `@comfi/testing`, and `@comfi/sponsor-api`.*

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
