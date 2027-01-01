# ADR 0011 rollout

## Deployment inventory

This inventory covers the deployments recorded in the repository. Check
the cluster and upgrade authority independently before any deployment.

| Environment | State and action |
| --- | --- |
| Localnet | [Anchor.toml](../../Anchor.toml) configures a disposable localnet deployment. Retire old fixtures. Use a new isolated ledger and a new state directory for each setup. Run `npm run localnet:setup`, then `npm run localnet:create-test-pool` using the printed environment. Keep any old snapshots separate. |
| Devnet | The [December 2 deployment](../devnet/README.md) at 54266bc, including pool 3, is archived. The public manifest and transactions remain evidence. Do not reuse its addresses or migrate its accounts. A new devnet environment needs a fresh program identity, matching IDL, authority, mint, treasury, global configuration and fixture manifest. |
| Mainnet | The [deployment record](../../README.md) reports no ComFi pools. No mainnet upgrade is scheduled. Do not enable a cluster using the testing build or the localnet program keypair. |
| Any other retained ledger | Unsupported until a deployment-specific migration and evidence reconciliation have passed. Stop before deploying a new binary over the old program. |

## Fresh accounts and release checks

Build with `anchor build -p comfi`. Run `npm run check:idl` to compare
the generated artifact against [comfi.json](comfi.json). When changing
the ABI intentionally, review the generated diff and update this snapshot
together with the readers and fixtures. Use `-- --features testing` only
on an isolated testing ledger. Initialize GlobalConfig once with the
deployment authority, six-decimal USDC mint and matching treasury. Verify
the program ID and vault authority before funding any pool.

Creation now allocates the control PDA from the seed `control` and pool key.
It follows the pool in the instruction. Specify closure timing or encode
None to select the one-day vote and one-day notice defaults. Verify the
opening roster version, creator eligibility, empty ballot, open control,
zero reserves, pool-owned vault and creator deposit. The first acquisition
or indexing transaction initializes progress. A ballot can open before it.
The closure tally instruction also requires control after the vault.

[accounts.json](accounts.json) contains only public program accounts from
an isolated testing validator. A single founder funded three published
cycles, approved two withdrawals of 10 and 20 USDC and a capped rebate,
then voted for closure during the fourth boundary. The capture stops in
Completion with a provisional 0.75 USDC rebate. To refresh this fixture,
repeat that sequence, fetch every ComFi account with getProgramAccounts
at one confirmed slot and group by IDL discriminator. Store address and
base64 data only. Keep signing material out of the snapshot.

Run `npm test` for IDL, shared, web and MCP parity and negative layout
tests. Run `npm run test:localnet:upgrades` for the disposable instruction
upgrade, rollback and synthetic field migration. The latter starts from
the current account layout and seeds historical approvals and receipts
in a disposable program copy. It exercises preservation across a layout
change. It does not convert archived accounts. Keep the seeding and
migration instructions out of the deployed program.

## Retained state

The [ADR 0012 gate](../adr12/README.md#gate-for-retained-deployments)
also applies. Keep the creator exit and verify every reward vault before
considering an upgrade.

The 665-byte Pool and 317-byte Member layouts cannot be used with these
clients. Never pad records or infer missing approvals from balances.
The closure-only migration instruction cannot perform a general upgrade.
For a newly discovered retained deployment, keep writes disabled until
all of the following are verified on a fork.

1. Capture a consistent slot with the old binary, IDL, owners, addresses,
   token balances, proposal pages, voter and election records, payment and
   effect receipts, and both published and staged progress. Account for
   every proposal ID and reconcile accepted ranges against the vault.
   Preserve the original archive for rollback.
2. Decode with the source layout. Relocate the 57-byte closure tally to
   byte 672 and the 96-byte edit history to 729 in the 825-byte Pool.
   Preserve existing tally weights, exit claims and edits. Retain both
   Member images, selector and pinned histories. In 662-byte members the
   version at byte 317 selects the image at 325 only when nonzero and no
   newer than the published cycle. History starts at 642. Reconcile roster
   counts and eligibility against the committed list, including exited
   historical voters. Preserve unpublished work separately.
3. Reconstruct the canonical control, unpaid liability and earned rebate
   journals, benefit index, escrow, surplus and paid receipts. Compare
   gross capital, net distributable balance and each member's claim before
   and after. Preserve transition IDs, cutoffs and retry deadlines. Never
   add discretionary blocking to an old vote.
4. Preserve original tallies, weighted receipts, thresholds and electorate
   history. Normalize passed closures into a single request using the
   original approval time and the later of the absolute timelock and the
   credited remaining cycle delay. On a compatible layout use
   `execute_close_pool` with control and any required historical electorate.
   Unfinished legacy votes keep their stored chain-time fallback. Verify
   the winner prevents ordinary writes and that the same boundary is owed.
5. Reject incomplete or contradictory evidence. Verify byte preservation
   of unchanged records, idempotence, rent, pending payments and closure
   refunds on the fork. A binary rollback alone cannot undo migrated data.
   Require an independently reviewed deployment-specific procedure before
   re-enabling any retained pool.
