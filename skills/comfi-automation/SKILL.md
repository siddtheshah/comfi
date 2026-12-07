---
name: comfi-automation
description: Find existing ComFi pool automations or write, test, and guide wallet-signed publication of a new manifest. Use for ComFi catalog selection, weekly bookings, receipt rewards, and provider adapters.
---

# ComFi automation authoring

## Check the catalog first

1. Before writing a draft or adapter, search the catalog on the user's intended network. Open their pool's **Automations** tab and search by purpose, title, type, or publisher. If you cannot reach the catalog, ask the user for search results or candidate manifest addresses so you can evaluate existing options first.
2. Inspect each plausible match's actual configuration against the user's requirements. Check the schedule or eligibility rules and amounts, the versioned type, publisher address, and available provider information. A wallet signature identifies the publisher. Verify any claimed provider endorsement separately. For an integration with access to funds, review its permissions, spending limits, recipients, and upgrade authority before recommending it.
3. If a suitable existing manifest meets the user's needs, share its address and use the pool attachment flow below. This avoids development cost and the security risk of introducing new code. If nothing suitable is available, explain the gap and proceed to drafting.

## Write the manifest

The current ComFi catalog publishes public, immutable configuration. Publishing and governance attachment record the manifest on-chain. Execution, provider installation, and treasury spending are future capabilities.

Confirm the intended behavior and ask for any missing values that affect the schedule, eligibility, or amounts. Preserve the user's wording and units when summarizing the rules. Deliver a UTF-8 `.json` file when possible, or a single paste-ready JSON object. Use exactly `typeId`, `title`, `description`, and `config` at the top level. Use `provider/name@version` with lowercase names and a positive integer version for the type ID. The type ID, title, and description have UTF-8 limits of 64, 80, and 160 bytes respectively. Use nonempty text without control characters. The prepared `config` must serialize to a JSON object of at most 384 UTF-8 bytes. Use public-facing values throughout and keep credentials, private receipt data, and wallet secrets out of the manifest.

Choose a registered type and supply all its fields. The built-in types reject extra config keys. Use positive safe JSON integers for amounts in lamports, up to `9007199254740991`. One SOL equals `1000000000` lamports.

| Type ID | `config` fields |
| --- | --- |
| `comfi/weekly-booking@1` | `venue` (text up to 80 UTF-8 bytes), `weekday` (full English weekday in UTC), `startUtc` (24-hour `HH:MM` in UTC), `durationMinutes` (integer 1–1440), `priceLamports` |
| `comfi/receipt-reward@1` | `category` (text up to 48 UTF-8 bytes), `reviewInstructions` (text up to 120 UTF-8 bytes), `rewardLamports`, `minimumReceiptLamports` |

For a weekly booking, confirm both the UTC day and time after converting from the requested time zone. A weekly manifest stores a fixed UTC schedule. If the user needs a fixed local time across daylight saving changes, discuss how to handle the UTC shift before preparing the manifest.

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

- In ComFi, open **Automations**. Use **Import a JSON manifest** to validate a file on import, or paste into **Manifest JSON** and select **Validate draft**. Review the normalized JSON and deployer details before publishing. If you have no access to the app or repository, check the JSON, fields, and byte limits and tell the user which checks you performed.
- With a ComFi checkout, run the same validator on the actual file from the repository root using Node.js 22.18 or newer. Replace `automation.json` with the draft path. Use the normalized result for review.

```sh
node --input-type=module -e "import { readFileSync } from 'node:fs'; import { automationDeployers } from './apps/web/src/automation-deployers.ts'; console.log(JSON.stringify(automationDeployers.prepare(JSON.parse(readFileSync(process.argv[1], 'utf8'))), null, 2))" -- automation.json
```

- Exercise the draft's behavior with concrete examples. In a checkout, use `nextBooking(config, now)` to check the next UTC occurrence, including just before, exactly at, and just after the slot. Use `previewReceiptReward(config, receipt)` to check an approved receipt at the minimum and cases with a smaller amount, a different category, or no approval. The receipt input has `category`, `amountLamports`, and `reviewerApproved` fields. Without runtime access, describe the expected outcomes as examples.
- For a new type, use the repository's `apps/web/src/automation-deployers.ts` as the source of truth. Implement and register a versioned `AutomationDeployer` with `getMetadata`, `authoringInstructions`, and a `prepare` function that validates and normalizes the config. The target app build must include the adapter before its authoring form can validate and publish manifests of that type. Exercise valid and invalid inputs in `apps/web/test/automation.test.ts` and run `node --test apps/web/test/automation.test.ts` from the repository root after installing workspace dependencies.
- For a protocol integration check, `node scripts/verify-automation-localnet.mjs` exercises publication and attachment governance for the built-in fixtures. Run it only against a local deployment with the testing build and a fresh cycle-zero test pool. The script sends transactions and advances the test pool's cycle. Use the actual draft in the app to verify its own localnet publication.

## Publish in ComFi

1. Open **Automations** in ComFi and verify the selected network. Connect ComFi Wallet, Phantom, or Backpack using the account the user wants shown as publisher.
2. Import or paste the JSON and validate it. Review the final public contents with the user. Select **Publish to catalog** and have the user approve the transaction in their wallet.
3. Record the displayed manifest address and transaction signature when available. Verify the entry by opening a pool on the same network, going to its **Automations** tab, and searching for the title or publisher. Publishing a revised manifest creates a new address.

## Attach an existing or newly published manifest

If the user wants to use the manifest in a pool, select it from that pool's catalog and choose **Propose attachment**. Pool governance must approve and execute the proposal before the attachment is recorded.
