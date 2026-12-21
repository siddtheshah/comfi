---
name: comfi-automation
description: Discover existing ComFi AutomationDeployer factories, build custom on-chain provider deployers and per-pool Automation instances, fund instances in USDC, and expose permissionless keeper cranks.
---

# ComFi automation development & pool installation

## 1. Check the deployer catalog first

1. Open the target pool's **Automations** tab and search the network's registered `AutomationDeployer` catalog by purpose, title, `typeId`, authority, or deployer address.
2. Inspect each candidate's on-chain bindings before proposing an installation:
   - Verify `deployer`, `deployerProgram`, `implementationProgram`, `approvedDeploymentSlot`, `authority`, and `typeId`.
   - Review the implementation program's upgrade authority, per-pool USDC configuration (`priceUsdcAtomic`, `rewardUsdcAtomic`, `callerRewardUsdcAtomic`), and parent deployer controls.
3. An `AutomationDeployer` is a shared provider factory with no baked-in pool configuration. If an existing deployer fits the pool's service provider, proceed directly to **Section 4** to configure and propose a per-pool `Automation` instance.

## 2. Authoring a custom on-chain provider program

When a service provider needs custom on-chain business rules (venue reservations, receipt verification, event hooks, downstream payouts):

1. **Parent `AutomationDeployer` account** (owned by `deployer_program`):
   - Write the 8-byte discriminator `sha256("account:AutomationDeployer")[..8]` followed by the Borsh-encoded `AutomationDeployerHeader` (`interface_version = 1`, `authority`, `implementation_program`, `type_id`, `title`, `description`) defined in `programs/comfi/src/automation.rs`, then any shared provider state (e.g. venue authority, accredited reviewer keys, settlement counters).
2. **Per-pool `Automation` instance account** (owned by `implementation_program`):
   - Write `sha256("account:Automation")[..8]` followed by `AutomationHeader` (`interface_version = 1`, `parent_pool`, `parent_deployer`, `deployer_program`, canonical `authority_bump` for `[b"automation_authority", instance]`, `installed`, `config_revision`, `config_hash`), then pool-specific state.
3. **Lifecycle, USDC funding & permissionless keeper cranks**:
   - Implement `automation_install(pool, initial_config)`, `automation_configure(config_bytes)`, and `automation_uninstall()`, verifying ComFi's installation-scoped `dispatch_authority` signer PDA (`[b"automation_dispatch", installation]`). ComFi forwards `parent_deployer` and `deployer_program` on every lifecycle CPI so the instance can read, mutate, or CPI into its parent deployer.
   - To request USDC funding from the pool, invoke ComFi's `request_automation_withdrawal` signed by `[b"automation_authority", instance]`. A funded pool member settles the request via `spend_automation` into the instance-authority-owned USDC account (or directly to a merchant when `requires_proposal` is approved).
   - Expose permissionless crank methods (`crank_weekly_booking`, `crank_receipt_reward`, etc.) that any keeper or third-party wallet can call while fronting SOL fees and fulfillment-record rent. Verify schedule/cutoffs and signed provider commitments (e.g., Ed25519 precompile), commit fulfillment records, pay beneficiaries in USDC, and pay optional USDC caller rewards from the instance's own USDC account atomically — never calling ComFi or spending pool SOL during execution.
   - Automations do not need an internal SOL balance to operate; any SOL balance used for SOL-native service interactions is purely an internal provider implementation detail.
   - See `programs/reference-automations/src/lib.rs` for reference implementations of `comfi/weekly-booking@1` and `comfi/receipt-reward@1`.

## 3. Registering a client adapter & publishing a deployer

1. Register a versioned `AutomationDeployer` adapter (`provider/name@version`) in `apps/web/src/automation-deployers.ts` implementing `getMetadata`, `defaultConfig`, `prepare`, `encodeConfig`, `decodeConfig`, and `recommendedCycleCapUsdc`.
2. Validate per-pool configuration bytes (`1–384` bytes) from a checkout using Node.js 22.18+:

```sh
node --input-type=module -e "import { automationDeployers } from './apps/web/src/automation-deployers.ts'; console.log(automationDeployers.prepareConfig(process.argv[1], JSON.parse(process.argv[2])))" -- comfi/weekly-booking@1 '{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceUsdcAtomic":2000000,"callerRewardUsdcAtomic":100000}'
```

3. Exercise schedule/eligibility helpers (`nextBooking`, `previewReceiptReward`) and run `node --test apps/web/test/automation.test.ts`.
4. In ComFi, open **Automations** (`Automation deployers`), validate the deployer specification (`typeId`, `title`, `description`, optional `serviceAuthority`), and select **Deploy & publish to catalog** to initialize the provider `AutomationDeployer` on-chain and register `RegisteredAutomationDeployer` in ComFi's catalog.

## 4. Configuring and installing an automation on a pool

1. Open the target pool's **Automations** tab. No pool SOL vault or SOL allowance is needed.
2. Select a published `AutomationDeployer`, customize the pool's **Instance configuration (JSON)** (`<= 384` encoded bytes), then select **Propose installation**.

| Reference Type ID | Provider Program | Per-pool `config` fields |
| --- | --- | --- |
| `comfi/weekly-booking@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `venue` (1–80 UTF-8 bytes), `weekday` (UTC English weekday), `startUtc` (`HH:MM` UTC), `durationMinutes` (1–1440), `priceUsdcAtomic`, `callerRewardUsdcAtomic` |
| `comfi/receipt-reward@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `category` (1–48 UTF-8 bytes), `reviewInstructions` (1–120 UTF-8 bytes), `rewardUsdcAtomic`, `minimumReceiptUsdcAtomic`, `callerRewardUsdcAtomic` |

3. The wallet transaction deploys the per-pool `Automation` instance from its parent `AutomationDeployer` (if not yet created), prepares `AutomationInstallation`, stages `AutomationProposalSpec`, and submits the `InstallAutomation` governance proposal. For full localnet verification, run `node scripts/verify-automation-localnet.mjs`.

## 5. Funding in USDC and running keepers

Once active, use `automationSpenderId(programId, installation)` as the target of a standard `SetSpenderLimit` proposal. The pool records a `SpenderCycle` for the execution cycle only.

Call `request_pool_usdc` (which CPIs to `request_automation_withdrawal`) to request USDC into the instance-authority-owned USDC token account, and have a funded pool member settle it with `spend_automation`. For a direct merchant payout, set `requires_proposal` and obtain an `ApproveWithdrawal` vote for that request. Keepers discover due work via `scripts/automation-keeper.mjs`, pay SOL from their own wallet, submit permissionless cranks with provider commitments, and receive the configured USDC caller reward atomically.
