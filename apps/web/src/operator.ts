import { Buffer } from 'buffer'
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js'
import { closureVotes, closureStatus, effectiveWithdrawalStatus, rolloverPhases } from '../../../extensions/comfi-mcp/src/rollover.ts'
import { ASSOCIATED_TOKEN_PROGRAM, encodeAction, deriveAta, type GovernanceSnapshot } from './governance.ts'

export type OperatorAction =
  | { kind: 'open_closure_ballot'; sequence: bigint }
  | { kind: 'vote_closure'; sequence: bigint; approve: boolean }
  | { kind: 'finalize_closure_ballot'; sequence: bigint }
  | { kind: 'recover_closure'; transition: bigint; batch: bigint }
  | { kind: 'settle_withdrawal'; index: bigint }
  | { kind: 'collect_rebate'; transition: bigint }

const tags = {
  open_closure_ballot: [76,27,42,12,113,56,73,190],
  vote_closure: [157,191,179,179,32,215,22,178],
  finalize_closure_ballot: [207,184,34,207,230,159,212,8],
  recover_closure: [200,51,121,235,191,44,128,201],
  settle_withdrawal: [107,168,201,20,9,243,200,142],
  collect_rebate: [211,159,122,61,195,246,132,15],
}

export function closureState({ pool, members, operator, now }: GovernanceSnapshot, wallet?: string | null) {
  const m = pool.metrics
  const member = members.find(v => v.wallet === wallet)
  const { control, ballot } = operator ?? {}
  const status = operator ? closureStatus(operator, m.ballot.winningDeadline, pool.cycleStartedAt + pool.cycleDurationSeconds, now)
    : { won: false, queuedBoundary: 0n, recoveryAt: 0n, recoveryDue: false, requiredYes: null }
  const available = !!control && control.ballotSequence === m.ballot.sequence && !m.isClosing && !status.won
  const voted = operator?.votes.find(v => v.wallet === wallet && v.sequence === ballot?.sequence)
  const eligible = (version: bigint, fallback: boolean) => {
    const entry = member?.closureHistory?.find(v => v.version === version)
    if (entry) return fallback ? entry.contributor : entry.funded
    return member?.status === 'Active' && (fallback ? member.totalContributions > 0n : member.isFunded)
  }
  let unrealized = 0n
  if (member) {
    const funded = pool.currentCycle > member.surplusCycle
      ? member.isFunded && member.fundedCycle === member.surplusCycle
      : member.isFunded && member.fundedCycle === pool.currentCycle && member.depositedTotal >= pool.memberObligationAmountAtomic
    const delta = m.cumulativeBenefitPerMember - member.lastBenefitIndex
    const accrued = funded && delta > 0n ? delta / 1_000_000_000_000n : 0n
    const junior = member.totalContributions - member.surplusAmount - member.cumulativeBenefitReceived - accrued
    unrealized = member.claimableSurplusEscrow + (member.closureClaimed ? 0n : member.surplusAmount + (junior > 0n ? junior : 0n))
  }
  const t = m.closureTally
  const fallback = !m.electorate.funded
  const totals = t && ballot ? closureVotes(t, m.electorate, now) : null
  return {
    ...status, voted, unrealized, capacity: totals?.denominator, objections: totals?.no, support: totals?.yes,
    needed: totals?.objectionsRequired,
    noticeEnd: control?.noticeEnd || (status.won ? m.ballot.winningDeadline + m.ballot.noticeSeconds : 0n),
    canOpen: available && (control.ballotSequence === 0n || ballot?.result === 'Lost') &&
      m.electorate.version > 0n && (t ? unrealized > 0n && ballot?.nominator !== wallet : eligible(m.electorate.version, fallback)),
    canVote: available && ballot?.result === 'Voting' && now >= ballot.openedAt && now < ballot.deadline &&
      (t ? eligible(m.electorate.version, fallback) : !voted && eligible(ballot.rosterVersion, ballot.fallback)),
    canFinalize: !!control && ballot?.result === 'Voting' && now >= ballot.deadline,
    canRecover: !!control && !m.isClosing && status.recoveryDue,
  }
}

function u64(n: bigint) {
  if (n < 0n || n >= 1n << 64n) throw new Error('Invalid operator index')
  const bytes = Buffer.alloc(8)
  new DataView(bytes.buffer, bytes.byteOffset, 8).setBigUint64(0, n, true)
  return bytes
}

export function buildOperatorTransaction(programId: string, wallet: string, snapshot: GovernanceSnapshot, op: OperatorAction) {
  const { pool, operator: state } = snapshot
  const control = state?.control
  if (!state || !control || control.pool !== pool.address) throw new Error('Missing pool control')
  const key = new PublicKey(pool.address), program = new PublicKey(programId), signer = new PublicKey(wallet)
  const derive = (seed: string, ...parts: Buffer[]) => PublicKey.findProgramAddressSync([Buffer.from(seed), key.toBuffer(), ...parts], program)[0]
  const meta = (address: string | PublicKey, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(address), isWritable, isSigner })
  const base = [meta(key, true), meta(derive('control'), true)]
  const progress = meta(derive('rollover'), true)
  const system = meta(SystemProgram.programId), token = meta('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  const payer = meta(signer, true, true), caller = meta(signer, false, true), member = meta(derive('member', signer.toBuffer()))
  const closure = closureState(snapshot, wallet)
  const data = [Buffer.from(tags[op.kind])]
  const transaction = new Transaction()
  let keys
  switch (op.kind) {
    case 'open_closure_ballot':
      if (!closure.canOpen || op.sequence !== control.ballotSequence + 1n) throw new Error('Cannot open this closure ballot')
      data.push(u64(op.sequence))
      keys = [payer, ...base, member, meta(derive('ballot', u64(op.sequence)), true), system,
        control.ballotSequence ? meta(derive('ballot', u64(control.ballotSequence)), true) : meta(program)]
      break
    case 'vote_closure':
      if (!closure.canVote || closure.voted?.approve === op.approve || typeof op.approve !== 'boolean' || op.sequence !== control.ballotSequence) throw new Error('Closure vote unavailable or already recorded')
      data.push(Buffer.from([+op.approve]))
      if (closure.voted) {
        if (!closure.voted.revision) throw new Error('Missing closure revision')
        data[0] = Buffer.from([97,32,176,22,97,177,27,181])
        data.push(u64(closure.voted.revision))
      }
      keys = [payer, ...base, meta(member.pubkey, true), meta(derive('ballot', u64(op.sequence)), true), meta(derive('vote', u64(op.sequence), signer.toBuffer()), true), system]
      break
    case 'finalize_closure_ballot':
      if (!closure.canFinalize || op.sequence !== control.ballotSequence) throw new Error('Closure ballot cannot be finalized')
      keys = [caller, ...base, meta(derive('ballot', u64(op.sequence)), true)]
      break
    case 'recover_closure':
      if (!closure.canRecover || op.transition !== control.transition || op.batch !== control.batch) throw new Error('Closure recovery is premature or checkpoint changed')
      data.push(Buffer.from([control.owner === 'Open' ? 0 : 1, rolloverPhases.indexOf(control.phase)]), u64(control.transition), u64(pool.currentCycle), u64(control.batch))
      keys = [...base, progress, caller]
      break
    case 'settle_withdrawal': {
      const l = state.liabilities.find(v => v.index === op.index)
      const request = snapshot.withdrawals.find(v => v.address === l?.request)
      const budget = state.budgets.find(v => v.transition === l?.transition)
      if (!l || l.paid || !request || budget?.decision !== 'Accepted' || budget.reserved < l.amount ||
          effectiveWithdrawalStatus(request, state, pool.metrics.isClosing) !== 'Outstanding' || request.liabilityIndex !== l.index) {
        throw new Error('No accepted outstanding liability for this request')
      }
      keys = [...base, progress, meta(derive('budget', u64(l.transition)), true), meta(derive('liability', u64(l.index)), true),
        meta(l.request, true), meta(l.mint), meta(pool.vault, true), meta(l.destination, true), token, caller]
      break
    }
    case 'collect_rebate': {
      const r = state.rebates.find(v => v.transition === op.transition)
      if (!r || r.paid || !r.amount || r.cycle >= pool.currentCycle || control.rebateReserve < r.amount) throw new Error('No earned rebate to collect')
      const destination = meta(deriveAta(new PublicKey(r.cranker), new PublicKey(r.mint)), true)
      // SPL CreateIdempotent also handles a cranker with only a SOL account.
      transaction.add(new TransactionInstruction({
        programId: ASSOCIATED_TOKEN_PROGRAM, data: Buffer.from([1]),
        keys: [payer, destination, meta(r.cranker), meta(r.mint), system, token],
      }))
      keys = [...base, progress, meta(derive('rebate', u64(r.transition)), true), meta(r.mint), meta(pool.vault, true),
        destination, token]
      break
    }
  }
  return transaction.add(new TransactionInstruction({ programId: program, keys, data: Buffer.concat(data) }))
}

type Action = OperatorAction | import('./governance.ts').GovernanceOperation
export function isOperatorAction(action: Action): action is OperatorAction {
  return Object.hasOwn(tags, action.kind)
}

// Compare durable effects, never attribute them to the local signature.
// Another cranker may have committed the same work during confirmation.
export function actionRecorded(before: GovernanceSnapshot, current: GovernanceSnapshot, wallet: string, action: Action) {
  const state = current.operator
  const member = current.members.find(v => v.wallet === wallet)
  switch (action.kind) {
    case 'open_closure_ballot': return state?.ballot?.sequence === action.sequence
    case 'vote_closure': return state?.votes.some(v => v.wallet === wallet && v.sequence === action.sequence && v.approve === action.approve)
    case 'finalize_closure_ballot': return state?.ballot?.sequence === action.sequence && state.ballot.result !== 'Voting'
    case 'recover_closure': return state?.control?.owner === 'Closure' && current.pool.currentCycle === before.pool.currentCycle
    case 'collect_rebate': return state?.rebates.some(r => r.transition === action.transition && r.paid)
    case 'settle_withdrawal': return state?.liabilities.some(l => l.index === action.index && l.paid)
    case 'spend': return current.withdrawals.some(v => v.address === action.request && v.status === 'Spent')
    case 'vote': return current.receipts.some(v => v.proposal === action.proposal.address && v.voter === member?.address && v.approve === action.approve)
    case 'create': return current.proposals.some(v => v.id === before.pool.nextProposalId && v.proposer === member?.address &&
      encodeAction(v.action).equals(encodeAction(action.action)) && (!action.policy || (action.policy.blocking === v.terms.policy.blocking &&
        action.policy.deferCycles === v.terms.policy.deferCycles && action.policy.reproposeAfter === v.terms.policy.reproposeAfter)))
    case 'finalize': return current.proposals.some(v => v.address === action.proposal.address && !['Queued', 'Open'].includes(v.state))
    case 'execute': return current.proposals.some(v => v.address === action.proposal.address && v.state === 'Executed') ||
      (action.proposal.action.kind === 'ClosePool' && current.pool.metrics.ballot.winningDeadline > 0n)
    case 'set_paused': return member?.isPaused === action.paused
    case 'leave_pool': return member?.status === 'Exited' || member?.status === 'Leaving'
    case 'claim_eviction_refund': return member?.claimableSurplusEscrow === 0n
    case 'claim_closure_refund': return member?.closureClaimed
  }
}
