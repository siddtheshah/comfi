---
name: comfi-automation
description: Discover existing ComFi AutomationDeployer factories, build custom on-chain provider deployers and per-pool Automation instances, fund instances in USDC, and configure internal keeper execution (dedicated registered keeper or open crankers).
---

# ComFi automation development & pool installation

## 1. Check the deployer catalog first

1. Open the target pool's **Automations** tab and search the network's registered `AutomationDeployer` catalog by purpose, title, `typeId`, authority, or deployer address.
2. Inspect each candidate's on-chain bindings before proposing an installation:
   - Verify `deployer`, `deployerProgram`, `implementationProgram`, `approvedDeploymentSlot`, `authority`, and `typeId`.
   - Review the implementation program's upgrade authority, internal keeper access policy (dedicated registered keeper vs. open crankers, and who can rotate it), per-pool USDC configuration (`priceUsdcAtomic`, `rewardUsdcAtomic`, `callerRewardUsdcAtomic`), and parent deployer controls.
3. An `AutomationDeployer` is a shared provider factory with no baked-in pool configuration. If an existing deployer fits the pool's service provider, proceed directly to **Section 4** to configure and propose a per-pool `Automation` instance.

## 2. Authoring a custom on-chain provider program

When a service provider needs custom on-chain business rules (venue reservations, receipt verification, event hooks, downstream payouts):

1. **Parent `AutomationDeployer` account** (owned by `deployer_program`):
   - Write the 8-byte discriminator `sha256("account:AutomationDeployer")[..8]` followed by the Borsh-encoded `AutomationDeployerHeader` (`interface_version = 1`, `authority`, `implementation_program`, `type_id`, `title`, `description`) defined in `programs/comfi/src/automation.rs`, then any shared provider state (e.g. venue authority, accredited reviewer keys, settlement counters).
2. **Per-pool `Automation` instance account** (owned by `implementation_program`):
   - Write `sha256("account:Automation")[..8]` followed by `AutomationHeader` (`interface_version = 1`, `parent_pool`, `parent_deployer`, `deployer_program`, canonical `authority_bump` for `[b"automation_authority", instance]`, `installed`, `config_revision`, `config_hash`), then pool-specific state (including any optional internal `registered_keeper` setting). ComFi's `AutomationHeader` and `AutomationInstallation` stay completely keeper-agnostic.
3. **Lifecycle, USDC funding & internal keeper execution**:
   - Implement `automation_install(pool, initial_config)`, `automation_configure(config_bytes)`, and `automation_uninstall()`, verifying ComFi's installation-scoped `dispatch_authority` signer PDA (`[b"automation_dispatch", installation]`). ComFi forwards `parent_deployer` and `deployer_program` on every lifecycle CPI so the instance can read, mutate, or CPI into its parent deployer.
   - To request USDC funding from the pool, invoke ComFi's `request_automation_withdrawal` signed by `[b"automation_authority", instance]`. A funded member may use `spend_automation` only for a capped payment to the instance authority’s USDC account. For one-time payments, set `requires_proposal` and obtain approval. Only `roll_cycle` may settle that request at its first eligible boundary. ComFi has retired the legacy automation SOL vault, SOL policies, and SOL pull instructions.
   - **Choose keeper access policy internally (ComFi stays keeper-agnostic)**: ComFi never stores or enforces who invokes an automation's execution cranks. Each automation decides internally whether to:
     - **Use a dedicated registered keeper**: store an optional `registered_keeper` in the automation's own state (configurable and rotatable via the automation's own authority or governance config) and reject execution cranks from any other caller; or
     - **Leave execution open to any cranker**: leave `registered_keeper` unset (or omit caller restrictions) so any keeper or third-party wallet can crank due work.
   - In both modes, the calling wallet fronts SOL fees and fulfillment-record rent. Execution crank instructions (`crank_weekly_booking`, `crank_receipt_reward`, etc.) verify the internal keeper check (if configured), schedule/cutoffs, and signed provider commitments (e.g., Ed25519 precompile), commit fulfillment records, pay beneficiaries in USDC, and pay any configured USDC caller reward from the instance's own USDC account atomically — never calling ComFi or spending pool SOL during execution.
   - Automations do not need an internal SOL balance to operate; any SOL balance used for SOL-native service interactions is purely an internal provider implementation detail.
   - See `programs/reference-automations/src/lib.rs` for reference implementations of `comfi/weekly-booking@1` and `comfi/receipt-reward@1` (currently exposing open cranks; optional internal `registered_keeper` support is tracked in `TASKLIST.md`).

## 3. Registering a client adapter & publishing a deployer

1. Register a versioned `AutomationDeployer` adapter (`provider/name@version`) in `apps/web/src/automation-deployers.ts` implementing `getMetadata`, `defaultConfig`, `prepare`, `encodeConfig`, `decodeConfig`, and `recommendedCycleCapUsdc`.
2. Validate per-pool configuration bytes (`1–384` bytes) from a checkout using Node.js 22.18+:

```sh
node --input-type=module -e "import { automationDeployers } from './apps/web/src/automation-deployers.ts'; console.log(automationDeployers.prepareConfig(process.argv[1], JSON.parse(process.argv[2])))" -- comfi/weekly-booking@1 '{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceUsdcAtomic":2000000,"callerRewardUsdcAtomic":100000}'
```

3. Exercise schedule/eligibility helpers (`nextBooking`, `previewReceiptReward`) and run `node --test apps/web/test/automation.test.ts`.
4. In ComFi, open **Automations** (`Automation deployers`), validate the deployer specification (`typeId`, `title`, `description`, optional `serviceAuthority`), and select **Deploy & publish to catalog** to initialize the provider `AutomationDeployer` on-chain and register `RegisteredAutomationDeployer` in ComFi's catalog.

## 4. Configuring and installing an automation on a pool

1. Open the target pool's **Automations** tab. No pool SOL vault or SOL allowance is needed, and ComFi's `AutomationInstallation` record stores no keeper address; any keeper configuration belongs to the automation's own state or config payload.
2. Select a published `AutomationDeployer`, customize the pool's **Instance configuration (JSON)** (`<= 384` encoded bytes), then select **Propose installation**.

| Reference Type ID | Provider Program | Per-pool `config` fields |
| --- | --- | --- |
| `comfi/weekly-booking@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `venue` (1–80 UTF-8 bytes), `weekday` (UTC English weekday), `startUtc` (`HH:MM` UTC), `durationMinutes` (1–1440), `priceUsdcAtomic`, `callerRewardUsdcAtomic` |
| `comfi/receipt-reward@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `category` (1–48 UTF-8 bytes), `reviewInstructions` (1–120 UTF-8 bytes), `rewardUsdcAtomic`, `minimumReceiptUsdcAtomic`, `callerRewardUsdcAtomic` |

3. The wallet transaction deploys the per-pool `Automation` instance from its parent `AutomationDeployer` (if not yet created), prepares `AutomationInstallation`, stages `AutomationProposalSpec`, and submits the `InstallAutomation` governance proposal. For full localnet verification, build both programs as described in [the verification guide](../../programs/comfi/adrs/0011-verification.md) and run `bash scripts/adr11-localnet.sh automation`.

## 5. Funding in USDC and running keepers

Once active, use `automationSpenderId(programId, installation)` as the target of a standard `SetSpenderLimit` proposal. Supply the active installation account when creating the proposal. An accepted rollover budget activates the grant in the following cycle.

Call `request_pool_usdc` (which CPIs to `request_automation_withdrawal`) to request USDC into the instance-authority-owned USDC token account, and have a funded pool member settle a capped request with `spend_automation`. For a direct merchant payout, set `requires_proposal` and obtain an `ApproveWithdrawal` vote for that request.

Wait for the timelock and cycle delay before expecting a payment. Check the request for `Spent` before treating the amount as received. When a verified failure occurs, read the outcome at `["withdrawal-outcome", approval]` for the reason and any replacement proposal. Continuing pools create the new vote automatically. A missing account or failed submission requires a fresh read of progress before retrying the same work. Never submit a second settlement signature for an approval. Pool rollover fees and any completion rebate are separate from provider rewards.

Keepers discover due work via `scripts/automation-keeper.mjs`, respect each automation's internal keeper policy (executing only when authorized as its registered keeper, or permissionlessly when open to any cranker), pay SOL from their own wallet, submit cranks with provider commitments, and receive any configured USDC caller reward atomically. Neither a registered keeper nor an open cranker gains pool membership, voting rights, or direct pool treasury access.
