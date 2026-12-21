---
name: comfi-automation
description: Discover existing ComFi AutomationDeployer factories, build custom on-chain provider deployers and per-pool Automation instances, or configure and propose pool AutomationInstallation and SOL spending policies.
---

# ComFi automation development & pool installation

## 1. Check the deployer catalog first

1. Open the target pool's **Automations** tab and search the network's registered `AutomationDeployer` catalog by purpose, title, `typeId`, authority, or deployer address.
2. Inspect each candidate's on-chain bindings before proposing an installation:
   - Verify `deployer`, `deployerProgram`, `implementationProgram`, `approvedDeploymentSlot`, `authority`, and `typeId`.
   - For any integration receiving a SOL allowance, review the implementation program's upgrade authority, payout `recipient` (typically the instance's `[b"automation_authority", instance]` PDA vault or a fixed merchant recipient), lifetime/per-draw/window SOL caps, and parent deployer controls.
3. An `AutomationDeployer` is a shared provider factory with no baked-in pool configuration. If an existing deployer fits the pool's service provider, proceed directly to **Section 4** to configure and propose a per-pool `Automation` instance.

## 2. Authoring a custom on-chain provider program

When a service provider needs custom on-chain business rules (venue reservations, receipt verification, event hooks, downstream payouts):

1. **Parent `AutomationDeployer` account** (owned by `deployer_program`):
   - Write the 8-byte discriminator `sha256("account:AutomationDeployer")[..8]` followed by the Borsh-encoded `AutomationDeployerHeader` (`interface_version = 1`, `authority`, `implementation_program`, `type_id`, `title`, `description`) defined in `programs/comfi/src/automation.rs`, then any shared provider state (e.g. court slot reservations, accredited reviewer keys, settlement counters).
2. **Per-pool `Automation` instance account** (owned by `implementation_program`):
   - Write `sha256("account:Automation")[..8]` followed by `AutomationHeader` (`interface_version = 1`, `parent_pool`, `parent_deployer`, `deployer_program`, canonical `authority_bump` for `[b"automation_authority", instance]`, `installed`, `config_revision`, `config_hash`), then pool-specific state.
3. **Lifecycle & SOL pull CPIs**:
   - Implement `automation_install(pool, initial_config)`, `automation_configure(config_bytes)`, and `automation_uninstall()`, verifying ComFi's installation-scoped `dispatch_authority` signer PDA (`[b"automation_dispatch", installation]`). ComFi forwards `parent_deployer` and `deployer_program` on every lifecycle CPI so the instance can read, mutate, or CPI into its parent deployer.
   - To draw SOL during custom instructions (`book_weekly_slot`, `claim_receipt_reward`, etc.), invoke ComFi's `pull_automation_sol(max_lamports, min_lamports, request_id)` signed by `[b"automation_authority", instance]`.
   - See `programs/reference-automations/src/lib.rs` for reference implementations of `comfi/weekly-booking@1` and `comfi/receipt-reward@1`.

## 3. Registering a client adapter & publishing a deployer

1. Register a versioned `AutomationDeployer` adapter (`provider/name@version`) in `apps/web/src/automation-deployers.ts` implementing `getMetadata`, `defaultConfig`, `prepare`, `encodeConfig`, `decodeConfig`, and `defaultPolicy`.
2. Validate per-pool configuration bytes (`1–384` bytes) from a checkout using Node.js 22.18+:

```sh
node --input-type=module -e "import { automationDeployers } from './apps/web/src/automation-deployers.ts'; console.log(automationDeployers.prepareConfig(process.argv[1], JSON.parse(process.argv[2])))" -- comfi/weekly-booking@1 '{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceLamports":20000000}'
```

3. Exercise schedule/eligibility helpers (`nextBooking`, `previewReceiptReward`) and run `node --test apps/web/test/automation.test.ts`.
4. In ComFi, open **Automations** (`Automation deployers`), validate the deployer specification (`typeId`, `title`, `description`, optional `serviceAuthority`), and select **Deploy & publish to catalog** to initialize the provider `AutomationDeployer` on-chain and register `RegisteredAutomationDeployer` in ComFi's catalog.

## 4. Configuring and installing an automation on a pool

1. Open the target pool's **Automations** tab. If the automation needs a SOL allowance, propose `PoolAutomationVault` closure recipients (`Propose SOL vault setup`), execute after approval, and fund the vault with SOL.
2. Select a published `AutomationDeployer`, customize the pool's **Instance configuration (JSON)** (`<= 384` encoded bytes), **SOL lifetime cap (lamports)**, and **Per-draw cap (lamports)**, then select **Propose installation**.

| Reference Type ID | Provider Program | Per-pool `config` fields |
| --- | --- | --- |
| `comfi/weekly-booking@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `venue` (1–80 UTF-8 bytes), `weekday` (UTC English weekday), `startUtc` (`HH:MM` UTC), `durationMinutes` (1–1440), `priceLamports` |
| `comfi/receipt-reward@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `category` (1–48 UTF-8 bytes), `reviewInstructions` (1–120 UTF-8 bytes), `rewardLamports`, `minimumReceiptLamports` |

3. The wallet transaction deploys the per-pool `Automation` instance from its parent `AutomationDeployer` (if not yet created), prepares `AutomationInstallation`, stages `AutomationProposalSpec`, and submits the `InstallAutomation` governance proposal. For full localnet verification, run `node scripts/verify-automation-localnet.mjs`.

## 5. Requesting pool USDC

For USDC-only providers, clear **Include a separate SOL allowance**. Once active, use `automationSpenderId(programId, installation)` as the target of a standard `SetSpenderLimit` proposal. The pool records a `SpenderCycle` for the execution cycle only.

Call `request_automation_withdrawal` by CPI with the instance authority PDA signer, rent payer and standard `WithdrawalArgs` in atomic USDC units. Use an instance-authority-owned USDC token account for capped payments. For a direct merchant payout set `requires_proposal` and obtain an `ApproveWithdrawal` vote for that request. A funded pool member executes `spend_automation`. See the testing-only `test_request_usdc` adapter and `scripts/verify-automation-localnet.mjs` for account order.
