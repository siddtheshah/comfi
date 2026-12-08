---
name: comfi-automation
description: Discover existing ComFi AutomationDeployers, author and validate automation configurations, deploy and register provider deployers, or propose per-pool Automation installations and SOL spending policies.
---

# ComFi automation authoring & deployment

## Check the catalog first

1. Before deploying a new `AutomationDeployer` or writing an adapter, search the catalog on the user's intended network. Open their pool's **Automations** tab and search by purpose, title, type, authority, or deployer address. If you cannot reach the catalog, ask the user for search results or candidate `AutomationDeployer` addresses so you can evaluate existing options first.
2. Inspect each plausible match's on-chain bindings and default configuration against the user's requirements:
   - Check `deployer`, `deployerProgram`, `implementationProgram`, `approvedDeploymentSlot`, `authority`, and `typeId`.
   - For any integration that will receive a SOL spending allowance, review the implementation program's upgrade authority, payout `recipient` (typically the instance's `[b"automation_authority", instance]` PDA vault or a fixed merchant recipient), lifetime/per-draw/window SOL caps, and parent deployer controls.
3. If an existing `AutomationDeployer` meets the user's needs, use the pool installation flow below to deploy a per-pool `Automation` instance from that parent deployer and submit an `InstallAutomation` governance proposal.

## Write the configuration draft

An `AutomationDeployer` lives on-chain under a provider program (`deployer_program`) and creates per-pool `Automation` instances under `implementation_program`. Each `Automation` binds an immutable `parent_pool` and `parent_deployer` so custom on-chain instructions (`book_weekly_slot`, `claim_receipt_reward`, lifecycle hooks, etc.) can interact with their parent deployer and draw authorized SOL from ComFi's `PoolAutomationVault` via `pull_automation_sol`.

Confirm the intended behavior and ask for any missing values that affect the schedule, eligibility, or amounts. Deliver a UTF-8 `.json` draft with `typeId`, `title`, `description`, and `config` at the top level. Use `provider/name@version` with lowercase names and a positive integer version for `typeId`. `typeId`, `title`, and `description` have UTF-8 limits of 64, 80, and 160 bytes respectively, without control characters. Encoded `config` bytes may be at most 384 bytes. Keep credentials, private receipt data, and wallet secrets out of public configuration.

| Type ID | Reference Provider Program | `config` fields |
| --- | --- | --- |
| `comfi/weekly-booking@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `venue` (text up to 80 UTF-8 bytes), `weekday` (full English weekday in UTC), `startUtc` (24-hour `HH:MM` in UTC), `durationMinutes` (integer 1–1440), `priceLamports` |
| `comfi/receipt-reward@1` | `H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK` | `category` (text up to 48 UTF-8 bytes), `reviewInstructions` (text up to 120 UTF-8 bytes), `rewardLamports`, `minimumReceiptLamports` |

```json
{
  "typeId": "comfi/weekly-booking@1",
  "title": "Weekly tennis court rental",
  "description": "Reserve a Riverside Tennis court every Tuesday at 23:00 UTC.",
  "config": {
    "venue": "Riverside Tennis",
    "weekday": "Tuesday",
    "startUtc": "23:00",
    "durationMinutes": 60,
    "priceLamports": 20000000
  }
}
```

## Test the draft

- In ComFi, open **Automations**. Import a `.json` file or paste into **Manifest JSON** and select **Validate draft** to inspect the normalized configuration and bound `deployerProgram` / `implementationProgram`.
- With a ComFi checkout, run the validator from the repository root using Node.js 22.18 or newer:

```sh
node --input-type=module -e "import { readFileSync } from 'node:fs'; import { automationDeployers } from './apps/web/src/automation-deployers.ts'; console.log(JSON.stringify(automationDeployers.prepare(JSON.parse(readFileSync(process.argv[1], 'utf8'))), null, 2))" -- automation.json
```

- Use `nextBooking(config, now)` and `previewReceiptReward(config, receipt)` in `apps/web/src/automation-deployers.ts` to verify schedule and reward thresholds.
- For a new custom provider program, implement the ADR 0007 wire headers (`AutomationDeployerHeader` and `AutomationHeader` in `programs/comfi/src/automation.rs`) and lifecycle hooks (`automation_install`, `automation_configure`, `automation_uninstall`), then register an `AutomationDeployer` adapter in `apps/web/src/automation-deployers.ts` with `deployerProgramId`, `implementationProgramId`, `prepare`, `encodeConfig`, `decodeConfig`, and `defaultPolicy`. Run `node --test apps/web/test/automation.test.ts`.
- For full cross-program protocol verification on localnet (`comfi` + `reference_automations`), run `node scripts/verify-automation-localnet.mjs` against a fresh cycle-zero testing pool.

## Deploy & publish an AutomationDeployer

1. Open **Automations** in ComFi and verify the selected network and that the provider program is deployed on that network. Connect ComFi Wallet, Phantom, or Backpack using the deployer authority wallet.
2. Import or paste the JSON and validate it. Select **Publish to catalog** and approve the transaction, which deploys the on-chain `AutomationDeployer` account on the provider program and registers `RegisteredAutomationDeployer` in ComFi's catalog.

## Install an automation on a pool

1. Open the target pool's **Automations** tab. If the pool plans to fund SOL allowances, configure the pool's `PoolAutomationVault` closure recipients (`Propose SOL vault setup`) through governance and fund it with SOL.
2. Select a published `AutomationDeployer` and choose **Propose installation**. The transaction deploys a per-pool `Automation` instance linked to `parent_pool` and `parent_deployer`, prepares the ComFi `AutomationInstallation`, stages the `AutomationProposalSpec`, and creates the `InstallAutomation` proposal for member voting and execution.
