import { effectiveThreshold } from './rollover-governance.ts'
import BN from 'bn.js'
import { type PublicKey, type AccountMeta } from '@solana/web3.js'
import { DISCRIMINATORS } from '../../extensions/comfi-mcp/src/rollover.ts'
import { automation, inventoryItem, meta, type Proposal, type Request, type State } from './rollover-state.ts'

// Only a passed ordinary vote with zero delays can require a new receipt in
// this very scan. ClosePool always uses its separate normalization path.
async function immediatelyExecutable(s: State, p: Proposal, historical?: PublicKey) {
  const { current, program } = s
  const work = s.progress?.active ? s.progress : null
  const cycle = current.currentCycle
  if (p.action.closePool || current.isLocked || cycle.lt(p.votingCycle)
      || (cycle.lt(p.deadlineCycle) && !p.executionMode.thresholdMet)
      || !(work?.executionDelay ?? current.proposalExecutionDelayCycles).isZero()) return false
  const a = p.action
  const governed = a.configureAutomation ?? a.invokeAutomation ?? a.uninstallAutomation
  const delay = governed
    ? (await program.account.automationInstallation.fetch(governed.installation, 'confirmed')).governance.timelockSeconds
    : work?.timelockSeconds ?? current.timelockSeconds
  if (!delay.isZero()) return false
  const voters = historical
    ? (await program.account.cycleElectorate.fetchNullable(historical, 'confirmed'))?.electorate?.governanceVoters
    : work?.governanceVoters ?? (current.votingMaturationCycles.isZero() && !current.votingMemberCount
        ? current.fundedMemberCount : current.votingMemberCount)
  if (!voters || p.yesVotes <= p.noVotes) return false
  const active = Math.max(1, voters - (a.evictMember && p.targetIsVoter ? 1 : 0))
  const threshold = effectiveThreshold(p)
  const cycles = BN.max(p.deadlineCycle.sub(p.votingCycle), new BN(0)).addn(1)
  const required = cycles.mul(new BN(active)).muln(threshold).addn(9999).divn(10000)
  return new BN(p.yesVotes).gte(required)
}

// Invalid references are still supplied. The program supersedes them before
// allocating a budget receipt, including duplicate approvals in this scan.
async function eligibleRequest(s: State, p: Proposal, key: PublicKey) {
  const info = await s.program.provider.connection.getAccountInfo(key, 'confirmed')
  if (!info?.owner.equals(s.program.programId) || info.data.length !== 226
      || !info.data.subarray(0, 8).equals(Buffer.from(DISCRIMINATORS.WithdrawalRequest))) return false
  const r = s.program.coder.accounts.decode<Request>('withdrawalRequest', info.data)
  return r.pool.equals(s.pool) && r.requiresProposal && r.status.pending
    && (!r.retryProposal || r.retryProposal.eq(p.id)) && !r.lastDueCycle?.eq(s.current.currentCycle)
}

// Use one proposal per scan. A preceding vote can change the eligibility of
// this request, so derive the next suffix only from committed chain state.
export async function scanBatch(s: State, cranker: PublicKey) {
  const { current, program, derive, expected } = s
  const work = s.progress?.active ? s.progress : null
  const cursor = work?.scanCursor ?? new BN(0)
  const retained = work?.retainedCount ?? new BN(0)
  const count = work?.scanBound ?? s.progress!.unresolvedCount
  if (retained.gt(cursor) || cursor.gte(count) || count.gt(current.nextProposalId)) {
    throw new Error('Inconsistent withdrawal scan')
  }
  const { inventory, page, key, proposal: p } = await inventoryItem(s, cursor)
  const accounts: AccountMeta[] = []
  const output = retained.divn(64)
  if (output.lt(page)) accounts.push(meta(derive('rollover-inventory', output), true))
  accounts.push(meta(key, true))
  const a = p.action
  const open = p.state.open || p.state.queued
  const governed = a.configureAutomation ?? a.invokeAutomation ?? a.uninstallAutomation
  if (open && governed) accounts.push(meta(governed.installation, true))
  const cycle = current.currentCycle
  const historical = open && p.deadlineCycle.lt(cycle) ? derive('cycle-electorate', p.deadlineCycle) : undefined
  if (historical) accounts.push(meta(historical))
  const { runtime, group, policy } = p.terms
  const cutoff = work?.cutoff ?? BN.min(s.now,
    current.cycleStartedAt.add(BN.min(current.cycleDurationSeconds, new BN(366 * 86400))))
  const due = (!current.isLocked || runtime.firstEligible !== null) && (open
    ? await immediatelyExecutable(s, p, historical)
    : p.state.executable && p.executableCycle.lte(cycle) && p.executableAfter.lte(cutoff))
  const transition = work ? expected.transition : expected.transition.addn(1)
  const receipt = () => meta(derive('receipt', transition, p.id), true)
  if (due && group.independent) {
    accounts.push(receipt())
    const provider = automation(a)
    if (provider && !current.isLocked && cycle.lte((runtime.firstEligible ?? cycle).addn(policy.deferCycles ?? 0))) {
      accounts.push(meta(provider.installation, true))
    }
  }
  const request = a.approveWithdrawal?.request
  if (request && (open || p.state.executable)) accounts.push(meta(request, true))
  if (due && group.budget && (!request || await eligibleRequest(s, p, request))) accounts.push(receipt())
  return program.methods.scanRolloverWithdrawals(page, cursor, expected)
    .accounts({ ...s.keys, cranker, inventory, vault: current.vault }).remainingAccounts(accounts)
}
