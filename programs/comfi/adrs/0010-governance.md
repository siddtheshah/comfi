# Governance at a cycle boundary

[ADR 0010](0010-pool-rebate-eligibility.md) fixes the ending electorate, cutoff and rule settings before resolving votes. An approved action is due only when its execution cycle and timelock have both elapsed at that cutoff. A lock defers actions other than closure. Executed proposals cannot be executed again. Finalizing a vote and executing an action earn separate units only in the batch that commits each transition.

Rollover settles one-time withdrawals before changing roles or membership. It checks funded, active member requesters in the ending cycle, including their deposited obligation, and checks automation requests against the approved installation generation and deployment. A cranker needs no membership or delegated spending authority.

## Effective dates

| Action | Standalone execution during N | Execution at the end of N |
| --- | --- | --- |
| Member or automation spending limit | Applies to the cycle N allowance. | Applies to N+1. The member must still be active. An automation must still be active with the same generation and deployment. |
| Configuration | Stages a complete pending configuration for N+1. | Stages the configuration before N+1 funding. The ending votes, timelocks and rebate still use the frozen N settings. |
| Admission | Adds an unfunded member. | Adds an unfunded member before member processing, without any share of ending benefits or votes. |
| Eviction | Removes the member and transfers or escrows their surplus. | Escrows surplus, preserves the ending funded flag through benefit settlement, then removes the member in the member pass. |

A spending limit authorizes future capped spends. It never grants funded status or creates a payment. The normal checks still apply at the time of spending. Replacing an allowance preserves any amount spent. Rollover uses ascending proposal IDs, so the last valid update to the same allowance or pending configuration wins.

## Account checks and stale actions

An automation limit proposal supplies the installation at creation. Its address is saved in the proposal after checking the pool and the generation-specific spender identity. The rollover transaction supplies that installation, its implementation and the canonical program data address, followed by the spender cycle account. A member limit supplies the exact proposed member address and the spender cycle account. The cranker funds any rent shortfall for the new account.

Admission requires the original active inviter, a free membership slot and the approved candidate's uninitialized member address. The cranker funds the candidate member account. Eviction requires the approved active target. Rollover escrows the surplus without letting the cranker choose a destination. Only the evicted wallet may claim it.

Missing or substituted accounts abort the transaction. Verified stale actions such as a removed invite sponsor, an already admitted candidate, an inactive spender or a superseded automation generation earn no execution unit. Ordinary calls retain their cycle and lock guards.

## Automation lifecycle

After payments, rollover processes approved automation actions in proposal ID order. Each action runs in a separate batch. Install, configure and invoke use the approved spec and the live provider deployment. Invoke uses the frozen cutoff for expiry and forwards only the approved call roles, with the installation's dispatch PDA as the sole signer. A verified stale approval becomes `Superseded` without an execution unit. For example, when two configuration changes target the same revision, the first successful update invalidates the second.

If a provider call fails, Solana rolls back the whole action batch. The proposal, cursor and operation count stay unchanged. There is no withdrawal failure or replacement vote. A cranker can retry after the provider recovers. A persistent failure can block rollover until the provider repairs the problem or a deployment change makes the approval stale. The [ADR 0011 checks](0011-verification.md) exercise the replacement isolation and expiry rules with `bash scripts/adr11-localnet.sh automation --provider-failure`.

Rollover uninstalls by revoking the ComFi link without calling the provider. It checks the latest successful install proposal so a vote from an earlier generation cannot revoke a replacement. Revocation prevents further pool funding even if the provider still reports an installed instance. Provider cleanup is optional during standalone uninstall. Existing provider obligations, internal keeper jobs and provider rewards stay outside pool rollover.
