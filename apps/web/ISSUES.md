# ComFi Web Application Issues & Misalignment Report

The following dispositions were verified against `next-release`. Backend and UserAccount findings are tracked in the [root findings log](../../ISSUES.md).

| Finding | Disposition |
| --- | --- |
| COMFI-WEB-01 | Addressed. The inviter's wallet signs an on-chain admission proposal, and the invitation tracks the confirmed proposal. [Invitation workflow](src/useInvitations.ts) |
| COMFI-WEB-04 | Deferred to the browser extension. The web panel explains that its current mode is advisory. [Copilot plan](../../TASKLIST.md#copilot-browser-extension) |
| COMFI-WEB-05 | Addressed. Governance evaluations record recommendations or policy decisions. Older entries that claimed execution display as unverified. [Evaluation engine](src/copilot-engine.ts) |
| COMFI-WEB-06 | Addressed for the advisory release. The web panel offers recommendations and omits unavailable execution controls. Transaction permissions are tracked in the [Copilot plan](../../TASKLIST.md#copilot-browser-extension). |
| COMFI-WEB-08 | Addressed. The Treasury tab displays cycle spending limits, pending withdrawals, and spend history from the chain. [Treasury view](src/TreasuryView.tsx) |
| COMFI-WEB-09 | Addressed. The wallet shows clipboard errors and confirms a copy after the write succeeds. [Wallet manager](src/WalletModal.tsx) |
| COMFI-WEB-10 | Addressed. The invitation form displays submission errors, including an inviter attempting to accept their own invitation. [Invitation form](src/InviteAcceptanceView.tsx) |

## Original audit

This document details critical, high, medium, and architectural misalignments, bugs, and design discrepancies identified in [`apps/web`](../../apps/web) relative to the Solana smart contract, [`TASKLIST.md`](../../TASKLIST.md), and workspace verification rules.

Audited on `next-release` at `d7968cc` (2026-10-29). Removed historical COMFI-WEB-02 and COMFI-WEB-03: browser-wallet localnet pool creation and signing now use `PoolAccountSetup`/`pool-setup.ts`. Public-cluster UserAccount setup remains explicitly deferred. The November 30, 2026 review removed COMFI-WEB-07 after the People tab added the member directory, vouch lineage, and lifecycle controls in `ab31db3`. The People tab now supports signed deposits and direct joins for open-admission pools, and shows confirmed deposits from available network transaction history. Backend and UserAccount findings are tracked in the [root audit](../../ISSUES.md).

---

### Status at the time of the audit

| Issue ID | Severity | Category | Description | Status |
| :--- | :--- | :--- | :--- | :--- |
| **COMFI-WEB-01** | **Critical** | Architecture / On-Chain State | Invitation webhook pipeline creates simulated mock proposals in `localStorage` instead of dispatching real on-chain `create_proposal(AdmitMember)` transactions | **Open** |
| **COMFI-WEB-04** | **High** | Feature Completeness | Copilot Supervised (Tier 2) and Autonomous (Tier 3) modes are disabled in the UI | **Open** |
| **COMFI-WEB-05** | **High** | Architecture / Automation | Copilot autonomous actions (cycle roll, proposal execute, auto-vote) are simulated in-memory audit logs without submitting Solana transactions | **Open** |
| **COMFI-WEB-06** | **Medium** | React Integration | Disconnected props: `CopilotPanel` is rendered in `App.tsx` without passing `onExecuteProposal` or `onRollCycle` handlers | **Open** |
| **COMFI-WEB-08** | **Medium** | Feature Gap | Spends & Treasury View (Cycle Limits, Authorizations, Pending Withdrawals) is completely missing from `apps/web` | **Open** |
| **COMFI-WEB-09** | **Medium** | Rule Violation / Zero-Evasion | `WalletModal.tsx` copyToClipboard silently catches errors and flags success on clipboard failure | **Open** |
| **COMFI-WEB-10** | **Low** | Error Handling / UX | Submitting invitation acceptance where candidate equals inviter throws uncaught React runtime exception | **Open** |

---

### Detailed findings from the original audit

---

### COMFI-WEB-01: Invitation Webhook Pipeline Uses Simulated Proposal Dispatch Instead of On-Chain Solana Transaction

- **Severity:** Critical
- **Category:** Architecture / On-Chain State
- **Affected Files:** [`apps/web/src/invitation-engine.ts:341-369`](../../apps/web/src/invitation-engine.ts#L341-L369), [`apps/web/src/InviteAcceptanceView.tsx:88-105`](../../apps/web/src/InviteAcceptanceView.tsx#L88-L105), [`apps/web/src/GovernanceView.tsx:86-100`](../../apps/web/src/GovernanceView.tsx#L86-L100)
- **Tasklist Reference:** [Member invitation and onboarding pipeline](../../TASKLIST.md#4-member-invitation--webhook-like-onboarding-pipeline-appsweb)

#### Description
When a candidate accepts an invitation in `InviteAcceptanceView`, `submitRecipientWallet()` triggers the webhook listener `dispatchAdmitMemberProposal()`. 

Instead of assembling an on-chain transaction instruction calling `create_proposal(ProposalAction::AdmitMember { candidate_wallet, vouched_by })` using the inviter's key or delegating signing:
```typescript
// apps/web/src/invitation-engine.ts
export async function dispatchAdmitMemberProposal(
  event: InvitationWebhookEvent
): Promise<AdmitMemberProposalDispatchResult> {
  // ... validation ...
  const proposalId = nextMockProposalId++
  const proposalAddress = `PropAdmit${proposalId}x${event.candidateWallet.slice(0, 8)}`
  const dispatchedAt = new Date().toISOString()

  return {
    success: true,
    proposalId,
    proposalAddress,
    poolAddress: event.poolAddress,
    candidateWallet: event.candidateWallet,
    vouchedBy: event.inviterAddress,
    actionType: 'AdmitMember',
    dispatchedAt,
  }
}
```
The result is recorded exclusively in browser `localStorage`. 

#### Impact
In [`GovernanceView.tsx`](../../apps/web/src/GovernanceView.tsx#L86-L100), proposals are fetched directly from the on-chain Solana cluster via `connection.getProgramAccounts(program, { filters: [...] })`. Because the webhook never broadcasts a transaction to the network, the admitted candidate proposal **never appears in the Governance View**, cannot be voted upon by members, and cannot be executed on-chain.

#### Recommended Remediation
Integrate `buildGovernanceTransaction` with `kind: 'create'` and `action: { kind: 'AdmitMember', candidateWallet, vouchedBy }` inside the webhook dispatch pipeline, signing with the active connected wallet or queueing it for 1-click user signature.

---

### COMFI-WEB-04: Copilot Supervised & Autonomous Tiers are Hardcoded Disabled in UI

- **Severity:** High
- **Category:** Feature Completeness
- **Affected Files:** [`apps/web/src/CopilotPanel.tsx:48, 92-98`](../../apps/web/src/CopilotPanel.tsx#L48-L98)
- **Tasklist Reference:** [ComFi Copilot](../../TASKLIST.md#5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb)

#### Description
`CopilotPanel.tsx` initializes Copilot in advisory mode and rejects attempts to switch to supervised or autonomous mode:
```typescript
// apps/web/src/CopilotPanel.tsx
const [config, setConfig] = useState<CopilotConfig>(() => ({ ...loadCopilotConfig(), tier: 'advisory' }))

const setTier = (tier: AutonomyTier) => {
  if (tier !== 'advisory') {
    setActionNotice('Automation is unavailable until transaction signing is connected.')
    return
  }
  updateConfig({ ...config, tier })
}
```
Furthermore, the Copilot greeting states: *"Transaction signing and proposal data are not connected yet."*

#### Impact
Users cannot enable or test Tier 2 (Supervised) or Tier 3 (Autonomous) delegation. The settings tabs exist visually, but clicks are intercepted and rejected.

#### Recommended Remediation
Wire transaction signing capabilities (via `wallet.sendTransaction`) into the copilot execution path or clarify that semi-autonomous and autonomous execution remain staged for post-pilot releases.

---

### COMFI-WEB-05: Copilot Autonomous Actions are Simulated Local Storage Entries

- **Severity:** High
- **Category:** Architecture / Automation
- **Affected Files:** [`apps/web/src/copilot-engine.ts:216-265`](../../apps/web/src/copilot-engine.ts#L216-L265)
- **Tasklist Reference:** [ComFi Copilot](../../TASKLIST.md#5-browser-based-delegated-ai-pool-assistant-comfi-copilot-appsweb)

#### Description
In `copilot-engine.ts`, evaluation routines for automated cycle rolls, proposal executions, and claims do not broadcast transactions to Solana. Instead, they synthesize local audit objects with `status: 'executed'`, `confidenceScore: 98`, and generated rationale text, appending them to `localStorage`.

#### Impact
No cycles are advanced on-chain, and no eligible proposals are executed on-chain by the Copilot engine. The audit log reports successful execution even though on-chain state remains unchanged.

#### Recommended Remediation
Provide explicit on-chain execution adapters that invoke `roll_cycle` or `execute_*` via the active wallet provider when user toggles permit.

---

### COMFI-WEB-06: Disconnected Props for Copilot Action Handlers

- **Severity:** Medium
- **Category:** React Integration
- **Affected Files:** [`apps/web/src/App.tsx:297-305`](../../apps/web/src/App.tsx#L297-L305), [`apps/web/src/CopilotPanel.tsx:31-32`](../../apps/web/src/CopilotPanel.tsx#L31-L32)

#### Description
`CopilotPanelProps` defines execution callbacks:
```typescript
interface CopilotPanelProps {
  onExecuteProposal?: (proposalId: number) => Promise<void> | void
  onRollCycle?: () => Promise<void> | void
}
```
In `App.tsx`, `<CopilotPanel />` is rendered without passing either prop:
```tsx
<CopilotPanel
  isOpen={copilotOpen}
  onClose={() => setCopilotOpen(false)}
  selectedPool={selected}
  networkName={NETWORK_LABELS[wallet.network]}
  walletConnected={wallet.connected}
  walletAddress={wallet.publicKey}
/>
```

#### Impact
Even if autonomy locks were bypassed, `CopilotPanel` has no handler to call back into `App.tsx` or `wallet` to execute proposals or roll cycles.

#### Recommended Remediation
Pass concrete `onExecuteProposal` and `onRollCycle` handlers that construct and send the appropriate transactions.

---

### COMFI-WEB-08: Spends & Treasury View Completely Missing from Web App

- **Severity:** Medium
- **Category:** Feature Gap
- **Affected Files:** [`apps/web/src/App.tsx`](../../apps/web/src/App.tsx), [`apps/web/src/GovernanceView.tsx`](../../apps/web/src/GovernanceView.tsx)
- **Tasklist Reference:** [Comprehensive pool web app](../../TASKLIST.md#3-comprehensive-pool-understanding-web-app-appsweb)

#### Description
No tab, modal, or component exists in `apps/web` for:
- Active cycle limits and authorized spenders.
- Pending withdrawal requests and justifications.
- Historical spend distribution logs.

#### Impact
Pool spend tracking cannot be audited or managed visually by members.

#### Recommended Remediation
Implement a `TreasuryView` component that reads `WithdrawalRequest` accounts and renders cycle spender allowances.

---

### COMFI-WEB-09: Silent Error Masking in `WalletModal.tsx` Clipboard Copy

- **Severity:** Medium
- **Category:** Rule Violation / Zero-Evasion
- **Affected Files:** [`apps/web/src/WalletModal.tsx:26-36`](../../apps/web/src/WalletModal.tsx#L26-L36)
- **Workspace Rule Reference:** *"Do not add try-catch statements to evade legitimate failure scenarios. Escalate when input arguments or parameters violate expectations."*

#### Description
In `WalletModal.tsx`, clipboard copy failures are caught and masked:
```typescript
const copyToClipboard = async (text: string, fieldName: string) => {
  try {
    await navigator.clipboard.writeText(text)
    setCopiedField(fieldName)
    setTimeout(() => setCopiedField(null), 2000)
  } catch {
    // Fallback
    setCopiedField(fieldName)
    setTimeout(() => setCopiedField(null), 2000)
  }
}
```

#### Impact
If clipboard writing fails (due to browser permissions, insecure context, or browser denial), the UI still reports `"✓ Copied"`, falsely confirming to the user that their address was copied.

#### Recommended Remediation
Remove error masking in the catch block and set an explicit error state (`setImportError('Failed to copy to clipboard')`).

---

### COMFI-WEB-10: Uncaught Error When Inviter Accepts Own Invitation

- **Severity:** Low
- **Category:** Error Handling / UX
- **Affected Files:** [`apps/web/src/InviteAcceptanceView.tsx:96`](../../apps/web/src/InviteAcceptanceView.tsx#L96), [`apps/web/src/invitation-engine.ts:398-400`](../../apps/web/src/invitation-engine.ts#L398-L400)

#### Description
When a candidate wallet equals the inviter address, `submitRecipientWallet()` throws an unhandled error:
```typescript
if (record.inviterAddress.toLowerCase() === validatedCandidate.toLowerCase()) {
  throw new Error('Candidate wallet cannot be identical to the inviter address')
}
```
In `InviteAcceptanceView.tsx`, the submission call does not catch this error, resulting in an uncaught exception in the browser during React discrete event dispatch.

#### Recommended Remediation
Add inline validation before form submission or handle the rejection in `InviteAcceptanceView.tsx` to display an inline error message.
