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
| **`@comfi/testing`** | [`apps/testing`](./apps/testing) | Developer test console and governance action simulator for localnet fixtures. |
| **`@comfi/sponsor-api`** | [`services/sponsor-api`](./services/sponsor-api) | Off-chain enrollment and capacity quotes. Member actions are wallet-funded. |
| **`comfi`** | [`programs/comfi`](./programs/comfi) | Anchor smart contract guarding USDC vaults, member accounts, cycles, and governance proposals. |

---

The [existing devnet contracts](fixtures/devnet/README.md) are obsolete. Use a fresh localnet deployment for ADR 0008.

## Installation & Setup

For complete, step-by-step setup instructions—including toolchain prerequisites (Node.js 22+, Rust, Solana CLI, Anchor CLI, WSL2), localnet validator setup, and environment configuration—please see the **[Installation Guide](./INSTALL.md)**.

---

## Pool automations

The instructions below describe the current implementation. [ADR 0009](programs/comfi/adrs/0009-execution-and-fee-payers.md) records the transition to caller-paid fees, USDC-funded automations and permissionless cranks. See the [backlog](TASKLIST.md) for pending work.

For USDC, install the provider on the pool, then open **Proposals → Create Proposal → SetSpenderLimit**. Select the active automation under **Target spender** and enter the USDC cap. The cap applies only to the cycle in which the proposal executes. Changing it preserves spending already recorded that cycle. Rollover requires a fresh grant, just as it does for members.

The provider signs a withdrawal request. A funded member executes it from the pool treasury. A capped withdrawal pays the automation’s own USDC account in full. Paying a merchant directly requires an approved `ApproveWithdrawal` proposal. The automation has no membership or voting rights. Providers handle scheduling and fulfillment. For USDC-only providers, clear **Include a separate SOL allowance** when installing.

Open a pool’s **Automations** tab to search the selected network’s registered `AutomationDeployer` catalog, configure and fund the pool’s dedicated `PoolAutomationVault` SOL balance, and inspect active `AutomationInstallation`s. Choosing a deployer lets pool members customize their per-pool **Instance configuration** and SOL spending caps, then select **Propose installation** to deploy the pool’s `Automation` instance from its parent `AutomationDeployer`, prepare `AutomationInstallation` and `AutomationProposalSpec`, and submit an `InstallAutomation` governance proposal. Executing the passed proposal dispatches `automation_install` via CPI with `parent_deployer` forwarded and activates the approved SOL pull allowance.

The app’s **Automations** (`Automation deployers`) page allows service providers to initialize an on-chain `AutomationDeployer` factory (`programs/reference-automations` for weekly tennis court rentals and charity receipt rewards, or any custom provider program) and register `RegisteredAutomationDeployer` in ComFi’s catalog without baking in pool-specific configuration. Download the [ComFi automation skill](skills/comfi-automation/SKILL.md) from that page for the provider wire specification and per-pool configuration reference.

Each provider implements the on-chain `AutomationDeployerHeader` and `AutomationHeader` wire contract (`programs/comfi/src/automation.rs`) under its own Solana program and registers a client adapter in `AutomationDeployerFactory`. [Adapters and samples](apps/web/src/automation-deployers.ts) · [Reference provider program](programs/reference-automations/src/lib.rs) · [ADR 0007](programs/comfi/adrs/0007-pool-service-automations.md)

To verify the full cross-program lifecycle on localnet—including deployer creation, per-pool instance deployment, parent-deployer slot/reviewer interaction, `PoolAutomationVault` funding, `pull_automation_sol` settlement, automation-originated `InvokeAutomation` proposals, and `UninstallAutomation`—run `npm run localnet:setup`, create a fresh cycle-zero pool with `npm run localnet:create-test-pool` (or `node scripts/create-test-pool.mjs --operation=next`), and run `node scripts/verify-automation-localnet.mjs`.

## Local testing console

After localnet setup, run `npm run dev:testing` and open the loopback URL printed by Vite. Sign in with username `fixture` and the random password printed in that terminal. Restarting the server rotates the password. Keep the terminal output private and avoid forwarding the port.

The console uses fixture keys in `.localnet` and only accepts the local validator at `http://127.0.0.1:8899` (also accepts `localhost:8899` over HTTP). Unset remote `VITE_SOLANA_RPC` or `COMFI_LOCALNET_RPC` overrides before starting it. Action requests require the console's exact HTTP origin and a JSON body of at most 16 KiB.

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

Set `VITE_SOLANA_RPC` to `http://127.0.0.1:8899`,
`https://api.devnet.solana.com`, or `https://api.testnet.solana.com` before starting
the web app. In Phantom, use **Settings → Developer Settings → Change Network**
(or **Testnet Mode**, depending on the extension version) to match that network.
For localnet, configure a custom RPC if your Phantom version supports it;
otherwise select the ComFi in-browser wallet. ComFi cannot switch or verify the
extension's selected network. This integration connects your public identity;
the current pool creation and initialization endpoints still require the mock
wallet and use the local development signer.

Provider API references: [Detecting Phantom](https://docs.phantom.com/solana/detecting-the-provider)
and [connection lifecycle](https://docs.phantom.com/solana/establishing-a-connection).

### Switching Solana networks

Use the navbar's **Localnet / Devnet / Testnet** selector to change ComFi's RPC
connection without restarting the app. **RPC settings** lets you override the
selected network's HTTP(S) endpoint for the current session. Each network keeps
its own endpoint. The health indicator checks `getHealth` immediately and every
30 seconds, with a five-second timeout; **Offline** includes the error details.
Pool reads, wallet balances, and SOL airdrops use the selected connection. The
mock deployment actions and test USDC faucet require the original localnet RPC.

Optional startup overrides are `VITE_LOCALNET_RPC`, `VITE_DEVNET_RPC`, and
`VITE_TESTNET_RPC`. `VITE_SOLANA_RPC` remains the initial endpoint. For a custom
initial hostname, set `VITE_SOLANA_NETWORK` explicitly. Set
`VITE_DEVNET_PROGRAM_ID` or `VITE_TESTNET_PROGRAM_ID` when ComFi has different
addresses on those clusters; otherwise the app queries `VITE_PROGRAM_ID`.
Changing ComFi's network does not change Phantom or Backpack's extension
settings; match the network there before signing. On-chain pool views reset
when switching networks so an old network's response cannot replace current data.

### User accounts with a browser passcode

The **User account** sidebar view creates a standalone on-chain identity with
your selected base wallet and a passcode-encrypted browser authenticator. You
can then submit a test transaction that updates the account's profile reference.
This currently runs on localnet only; the mock wallet is unsupported.

Run `npm run user-account:localnet`, then in another terminal start the app with
`VITE_SOLANA_RPC=http://127.0.0.1:18899 npm run dev`. Select a base wallet, fund it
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
