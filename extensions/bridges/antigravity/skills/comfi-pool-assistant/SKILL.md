---
name: comfi-pool-assistant
description: Inspect ComFi Solana pools, proposals, quorum health, and member status via the local comfi-mcp server, and prepare browser signing links for user-approved actions.
---

# ComFi Pool Assistant

Use the locally configured `comfi` MCP server tools to help the user inspect and manage their ComFi community finance pools:

1. Call `comfi_get_network_status` to confirm Solana RPC connectivity and ComFi program deployment.
2. Call `comfi_list_pools` to discover active pools, vault balances, cycle status, and quorum health.
3. Call `comfi_get_pool_governance` with a `poolAddress` to inspect proposals, vote counts, and member statuses.
4. Call `comfi_get_member_status` with `poolAddress` and `walletAddress` to check funding, voting maturity, and claimable surplus.
5. Never ask for or handle private keys. Whenever the user wants to vote, execute/finalize a proposal, roll a cycle, or claim a refund, call `comfi_prepare_action_link` and present the generated ComFi browser signing link so the user can review and sign in their wallet.
