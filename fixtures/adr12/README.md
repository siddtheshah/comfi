# Enrollment inventory · 2027-01-01

[ADR 0012](../../programs/comfi/adrs/0012-wallet-onboarding.md) task 12.01
covers the [recorded deployments](../adr11/README.md). No retained reward
budget was identified. **Keep cancellation available on any unverified
ledger.** This inventory authorizes neither an upgrade nor removal of a
creator exit. [F1](../../ISSUES.md) remains open for unresolved deployments.

## Archived devnet

The [manifest](../devnet/public.json) identifies ComFi
`3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP` at commit `54266bc`.
Finalized reads from `https://api.devnet.solana.com` matched the executable,
ProgramData address, deployment slot 528722958, 712648-byte payload length,
upgrade authority, global configuration and test mint. This checks deployment
metadata, not a reproducible binary hash.

- Slot 539379427 returned 50 program accounts. All discriminators match
  historical types, including four SponsorQuoteReceipt records. There were
  zero EnrollmentBudget and zero SponsoredEnrollment accounts.
- Slot 539379533 returned next pool ID 9 and all nine pools (0 through 8).
  Each recorded creator is `FoAfHiY4yxfneJ6ogXNf1PzxyC8ykGGVJjyGZAPuFC3k`.
  Pool 3 matches the manifest, including its pool vault. Its 10 USDC deposit
  and 1 USDC treasury fee are outside the reward ledger.
- In that same batch all nine enrollment PDAs and all nine corresponding
  test-mint associated token accounts were absent. No vault holds a current
  creator claim. The archived source predates enrollment funding (`07098ba`)
  and the USDC reward implementation (`775a8dd`). There are no protocol
  reward vault lifetimes to reconcile for that version. Outstanding reward
  principal and associated budget/vault rent are zero. Account absence alone
  cannot establish historical flows on a reward-capable version.

### Reproduce the evidence

Run `node --test scripts/adr12-inventory.test.mjs` for offline checks.
[devnet.json](devnet.json) preserves the finalized slots and public RPC
fields used by the test. To refresh, request unfiltered getProgramAccounts
with context and base64 data. Keep each address, owner and first eight
bytes in hex. Compare the scan with getMultipleAccounts for the program,
ProgramData, global and each ordered triple of pool, enrollment budget and
reward vault. Keep the first 146 bytes in base64, owner, executable flag,
full size and explicit nulls. Derive pools from the historical global counter
using little-endian u64 IDs. Derive each budget from `enrollment` and the pool
key, then its SPL associated token account using the global mint. Investigate
any change in version, count, account type or balance before replacing evidence.

## Other environments

- **Mainnet** — [deployment records](../../README.md) list no pools or
  separate deployment ID. Finalized getAccountInfo for the above ID at
  `https://api.mainnet-beta.solana.com` returned null at slot 488492596.
  This result covers only that ID.
- **Localnet** — The [ADR 11 capture](../adr11/accounts.json) at `8d4659a`
  contains 26 program accounts, one pool (ID 0, creator
  `92CudvFbL7Tyw2RkWC7NU1ehdNBSjy8FEG1TsJaN8wgz`) and no enrollment budget
  or reward record. Its Budget is a cycle account. The snapshot excludes
  SPL balances. No validator answered at 127.0.0.1:8899. Live balances and
  historical flows are unknown. Starting a fresh ledger cannot verify them.
- **Other retained ledgers** — None identified in the records. Treat any
  additional ID, snapshot or private deployment as unresolved.

## Gate for retained deployments

**Blocked for every retained ledger.** Keep the current binary, ledger and
keys available. Do not reset a retained validator or promote an upgrade
from the [localnet verification](../../programs/comfi/adrs/0012-verification.md).
The release checks compare a freshly generated IDL to the fixture
(`npm run check:idl`) and require the creator exit in the
[fixture tests](../../scripts/adr12-inventory.test.mjs) (`npm test`).
These checks cannot enforce the gate on an operator using a separate CLI.

Before any retained upgrade, repeat the inventory against a finalized snapshot
of that deployment and identify the source layout. For each budget lifetime
verify pool creator, PDA and bump, recorded vault, SPL owner program, token
authority, mint and actual amount. Check closed and reopened addresses against
transaction history. In atomic USDC units reconcile opening amount plus all
credits (including unsolicited transfers) to successful rewards plus returns
to creator-owned accounts plus closing amount. Count each transfer once by
signature and instruction index. Track SOL rent separately. Missing history,
an orphan vault, an inaccessible ledger or any difference blocks retirement
there. Rehearse the actual deployed layout, migration and rollback on an
isolated copy. Verify creator recovery with that deployment's accounts,
including under closure, and reconcile pool liabilities, refunds and vault
balances before and after migration. Preserve a usable exit until all claims
are paid and all reward vaults and budgets are closed. Require a separate
deployment decision with the reviewed evidence and exact binary identity.

## Creator recovery check (12.02)

With the pinned tools, build reference_automations and a testing ComFi
binary as in [the localnet runner](../../scripts/adr11-localnet.sh), then
run `bash scripts/adr11-localnet.sh recovery`. The 2027-01-01 run on
Solana 3.1.10 used synthetic legacy budgets on an isolated ledger. Each
nonempty vault returned 1,000,007 atomic units (including seven above the
slot value) to the creator. Both accounts closed and all rent returned for
ordinary cancellation, an empty budget, immediate seal, publication handoff
and expired recovery. A frozen destination left both accounts intact until
thaw and retry. The checks compare pool, control, pool vault and member
accounts byte for byte and reject premature or repeated cancellation.
These results cover the tested program layout only. The deployment gate
above still applies.
