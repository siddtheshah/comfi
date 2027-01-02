import { effectiveThreshold } from './rollover-governance.ts'
import { readRefundPhase, closureWallet, readPublishedMember, closureVotes, fetchOperatorState } from '../../extensions/comfi-mcp/src/rollover.ts'
import { readState, type RolloverProgram } from './rollover-state.ts'
import BN from 'bn.js'
import { PublicKey, type Keypair, type Connection, type AccountMeta } from '@solana/web3.js'
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token'

// The keeper and console load the build's IDL dynamically.
type Client = RolloverProgram & {
  programId: PublicKey
  provider: { connection: Connection, publicKey?: PublicKey }
  account: Record<string, any>
  methods: Record<string, (...args: any[]) => any>
}
const meta = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isWritable, isSigner: false })
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
const u64 = (n: BN) => {
  if (!BN.isBN(n) || n.isNeg() || n.bitLength() > 64) throw new Error('Invalid unsigned 64-bit identifier')
  return n.toArrayLike(Buffer, 'le', 8)
}

export async function chainSeconds(rpc: Pick<Connection, 'getSlot' | 'getBlockTime'>) {
  const now = await rpc.getBlockTime(await rpc.getSlot('confirmed'))
  if (now === null || !Number.isSafeInteger(now) || now < 0) throw new Error('Missing or invalid confirmed chain time')
  return now
}

export function closureSchedule(pool: any, control: any, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid chain time')
  const { winningDeadline: win, noticeSeconds } = pool.ballot
  const won = win.gtn(0) && win.lte(new BN(now))
  const sealed = Boolean(pool.isClosing || control.owner.closure)
  const due = pool.cycleStartedAt.add(BN.min(pool.cycleDurationSeconds, new BN(366 * 86400)))
  const owed = won && !sealed && (Boolean(control.owner.rollover) || due.lte(win))
  const boundary = owed ? (control.owner.rollover ? control.transition : control.transition.addn(1)) : null
  const recovery = owed ? win.addn(14400) : null
  if (owed && !control.queuedBoundary.isZero() &&
    (!control.queuedBoundary.eq(boundary) || !control.recoveryAt.eq(recovery))) {
    throw new Error('Inconsistent closure queue')
  }
  return {
    won, sealed, owed, queuedBoundary: boundary?.toString() ?? null,
    recoveryAt: recovery?.toString() ?? null, recoveryDue: Boolean(recovery?.lte(new BN(now))),
    noticeEnd: win.gtn(0) ? win.add(noticeSeconds).toString() : null,
  }
}

// Reconcile only a durable, operation-specific postcondition. An unchanged
// receipt or a failed second read must still surface the original error.
async function confirmed(send: () => Promise<string>, committed: () => Promise<boolean>) {
  try {
    return { tx: await send(), reconciled: false }
  } catch (cause) {
    if (await committed()) return { tx: null, reconciled: true }
    throw cause
  }
}

export function rolloverOperator(program: Client, pool: PublicKey, signer: Keypair) {
  const id = program.programId
  const derive = (seed: string, ...args: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(seed), ...args], id)[0]
  const address = (seed: string, ...args: Buffer[]) => derive(seed, pool.toBuffer(), ...args)
  const control = address('control'), progress = address('rollover')
  const read = (name: string, key: PublicKey) => program.account[name].fetch(key, 'confirmed')
  const state = () => read('pool', pool)
  const guard = () => read('control', control)
  const ballotAt = (n: BN) => address('ballot', u64(n))
  const submit = (builder: any) => builder.signers([signer]).rpc({ commitment: 'confirmed' })
  const scoped = (name: string, offset: number) => program.account[name].all([
    { memcmp: { offset, bytes: pool.toBase58() } },
  ]) as Promise<Array<{ publicKey: PublicKey, account: any }>>
  async function snapshot() {
    const bank = await readState(program, pool)
    const p: any = bank.current, c: any = bank.control
    const now = bank.now.toNumber()
    if (c.schema !== 1 || !c.pool.equals(pool)) throw new Error('Invalid pool control')
    return { p, c, now, poolBytes: bank.poolBytes, work: bank.progress, schedule: closureSchedule(p, c, now) }
  }

  async function ballotAction(action: 'open' | 'approve' | 'reject' | 'finalize') {
    const p = await state()
    const prev = p.ballot.sequence
    const sequence = action === 'open' ? prev.addn(1) : prev
    if (sequence.isZero()) throw new Error('No closure ballot')
    const ballot = ballotAt(sequence)
    const signerKey = signer.publicKey
    const voter = address('member', signerKey.toBuffer())
    const keys = { pool, control, ballot, signer: signerKey }
    if (action === 'open') {
      const previous = prev.isZero() ? null : ballotAt(prev)
      return confirmed(() => submit(program.methods.openClosureBallot(sequence).accounts({ ...keys, voter, previous })),
        async () => (await state()).ballot.sequence.eq(sequence) &&
          (await read('closureBallot', ballot)).nominator.equals(signerKey))
    }
    if (action === 'finalize') {
      return confirmed(() => submit(program.methods.finalizeClosureBallot().accounts(keys)),
        async () => !(await read('closureBallot', ballot)).result.voting)
    }
    if (action !== 'approve' && action !== 'reject') throw new Error('Invalid ballot choice')
    const receipt = address('vote', u64(sequence), signerKey.toBuffer())
    const yes = action === 'approve'
    const existing = await program.account.closureVote.fetchNullable(receipt, 'confirmed')
    if (existing?.approve === yes) throw new Error('Closure choice already recorded')
    const method = existing ? program.methods.reviseClosure(yes, existing.revision) : program.methods.voteClosure(yes)
    return confirmed(() => submit(method.accounts({ ...keys, voter, receipt })),
      async () => (await program.account.closureVote.fetchNullable(receipt, 'confirmed'))?.approve === yes)
  }

  async function recover() {
    const { p, c, schedule } = await snapshot()
    if (!schedule.recoveryDue) throw new Error('Closure recovery is not due')
    const { owner, phase, transition, batch } = c
    const expected = { owner, phase, transition, batch, cycle: p.currentCycle }
    return confirmed(() => submit(program.methods.recoverClosure(expected).accounts({
      pool, control, progress, cranker: signer.publicKey,
    })), async () => {
      const fresh = await state()
      return fresh.isClosing && fresh.currentCycle.eq(p.currentCycle) && Boolean((await guard()).owner.closure)
    })
  }

  async function settle(index: BN) {
    const liability = address('liability', u64(index))
    const [entry, p] = await Promise.all([read('liability', liability), state()])
    const budget = address('budget', u64(entry.transition))
    const b = await read('budget', budget)
    if (!entry.pool.equals(pool) || !entry.index.eq(index) || !b.decision.accepted ||
      index.lt(b.first) || index.gte(b.end) || entry.paid) throw new Error('No accepted unpaid withdrawal at this index')
    const { request, mint, destination } = entry
    return confirmed(() => submit(program.methods.settleWithdrawal().accounts({
      pool, control, progress, budget, liability, request, mint, destination, vault: p.vault, cranker: signer.publicKey,
    })), async () => (await read('liability', liability)).paid)
  }

  async function collect(transition: BN, destination?: PublicKey) {
    const rebate = address('rebate', u64(transition))
    const [entry, p] = await Promise.all([read('rebate', rebate), state()])
    if (!entry.pool.equals(pool) || !entry.transition.eq(transition) || entry.paid) throw new Error('No unpaid rebate')
    const { cranker, mint } = entry
    const ata = destination ?? getAssociatedTokenAddressSync(mint, cranker, true)
    const payer = program.provider.publicKey
    if (!payer) throw new Error('Missing rebate fee payer')
    const setup = destination ? [] : [createAssociatedTokenAccountIdempotentInstruction(payer, ata, cranker, mint)]
    return confirmed(() => program.methods.collectRebate().accounts({
      pool, control, progress, rebate, mint, destination: ata, vault: p.vault,
    }).preInstructions(setup).rpc({ commitment: 'confirmed' }), async () => (await read('rebate', rebate)).paid)
  }

  async function successor(predecessor: PublicKey) {
    const [p, prior] = await Promise.all([state(), read('proposal', predecessor)])
    const runtime = prior.terms.runtime
    if (!prior.pool.equals(pool) || !runtime.successorDue || runtime.successor ||
        p.currentCycle.lt(runtime.successorDue) || p.isClosing) throw new Error('Successor is not due')
    const next = address('proposal', u64(p.nextProposalId))
    const a = prior.action
    const extra: AccountMeta[] = []
    async function authority(installation: PublicKey) {
      const link = await read('automationInstallation', installation)
      const program = link.implementationProgram
      const [data] = PublicKey.findProgramAddressSync([program.toBuffer()], loader)
      extra.push(meta(program), meta(data))
    }
    if (a.approveWithdrawal) {
      const { request } = a.approveWithdrawal
      const r = await read('withdrawalRequest', request)
      extra.push(meta(request, true), meta(r.installation ?? r.requester))
      if (r.installation) await authority(r.installation)
    } else if (a.setSpenderLimit) {
      extra.push(meta(prior.actionBinding ?? a.setSpenderLimit.member))
      if (prior.actionBinding) await authority(prior.actionBinding)
    } else if (a.evictMember) extra.push(meta(a.evictMember.member))
    else if (a.admitMember) extra.push(meta(address('member', a.admitMember.candidateWallet.toBuffer())), meta(prior.proposer))
    else if (!a.configurationModification) {
      const auto = a.installAutomation ?? a.configureAutomation ?? a.invokeAutomation ?? a.uninstallAutomation
      if (!auto) throw new Error('No successor for this action')
      extra.push(meta(auto.installation, true))
      if (auto.specHash) {
        extra.push(meta(address('automation_spec', Buffer.from(auto.specHash))))
        await authority(auto.installation)
      }
    }
    return confirmed(() => submit(program.methods.materializeSuccessor().accounts({
      pool, control, predecessor, successor: next, payer: signer.publicKey,
    }).remainingAccounts(extra)), async () => {
      const original = await read('proposal', predecessor)
      return original.terms.runtime.successor?.eq(p.nextProposalId) === true
    })
  }

  const journal = () => fetchOperatorState(program.provider.connection, id, pool.toBase58())
  async function status() {
    const { p, c, now, poolBytes, work, schedule } = await snapshot()
    const key = address('member', signer.publicKey.toBuffer())
    const [records, proposals, info] = await Promise.all([
      journal(), scoped('proposal', 8), program.provider.connection.getAccountInfo(key, 'confirmed'),
    ])
    if (info && !info.owner.equals(id)) throw new Error('Invalid member account owner')
    const member = info ? readPublishedMember(key.toBase58(), info.data, BigInt(p.currentCycle.toString())) : undefined
    if (member && (member.pool !== pool.toBase58() || member.wallet !== signer.publicKey.toBase58())) {
      throw new Error('Member does not match pool and wallet')
    }
    const wallet = closureWallet(member, p, records.ballot, BigInt(now), schedule.won)
    const staged = work?.stagedPool.length
      ? program.coder.accounts.decode<any>('pool', Buffer.from(work.stagedPool)) : null
    const settings = (s: any) => ({
      members: s.memberCount, funded: s.fundedMemberCount, threshold: s.voteThreshold,
      obligation: s.memberObligationAmount.toString(), duration: s.cycleDurationSeconds.toString(),
    })
    const [after, refreshed] = await Promise.all([guard(), program.provider.connection.getAccountInfo(pool, 'confirmed')])
    if (!refreshed?.owner.equals(id) || !refreshed.data.equals(poolBytes) ||
        !records.control || !after.batch.eq(c.batch) || !after.transition.eq(c.transition) ||
        !after.ballotSequence.eq(c.ballotSequence) || !after.owner[Object.keys(c.owner)[0]]) {
      throw new Error('Operator checkpoint changed. Refresh status.')
    }
    const detail = {
      pool: pool.toBase58(), now, cycle: p.currentCycle.toString(), committed: settings(p),
      staged: staged && { ...settings(staged), cycle: p.currentCycle.addn(1).toString() },
      refundPhase: readRefundPhase(poolBytes),
      wallet: { address: signer.publicKey.toBase58(), ...wallet },
      ...schedule, control: records.control, ballot: records.ballot && { ...records.ballot,
        ...(p.closureTally && closureVotes({ ...p.closureTally, ...p.closureTally.live }, p.electorate, BigInt(now))) }, budget: records.budget,
      outstanding: records.liabilities.filter(l => !l.paid), rebates: records.rebates.filter(r => !r.paid),
      proposals: proposals.map(({ publicKey, account: q }) => ({
        address: publicKey.toBase58(), id: q.id.toString(),
        state: p.isClosing && (q.state.open || q.state.queued || q.state.executable)
          ? (q.action.approveWithdrawal && records.liabilities.some(l => l.request === q.action.approveWithdrawal.request.toBase58()
            && l.transition.toString() === q.terms.runtime.transition.toString())
            ? 'Accepted' : 'PoolClosed') : Object.keys(q.state)[0],
        tally: q.terms.tally && { completed: q.terms.tally.completed, available: q.terms.tally.available.toString(),
          yes: q.yesVotes, no: q.noVotes, turnoutBps: q.terms.tally.turnoutBps },
        terms: {
          threshold: effectiveThreshold(q), mode: Object.keys(q.executionMode)[0], group: Object.keys(q.terms.group)[0],
          policy: q.terms.policy, baseCycle: q.terms.baseCycle.toString(), targetVersion: q.terms.targetVersion.toString(),
          votingCycle: q.votingCycle.toString(), deadlineCycle: q.deadlineCycle.toString(),
          executableCycle: q.executableCycle.toString(), executableAfter: q.executableAfter.toString(),
        },
        disposition: q.state.executed ? 'executed' : Object.keys(q.terms.runtime.disposition)[0],
        expiry: q.terms.runtime.expiry.toString(), successor: q.terms.runtime.successor?.toString() ?? null,
        successorDue: p.isClosing ? null : q.terms.runtime.successorDue?.toString() ?? null,
      })),
    }
    return JSON.parse(JSON.stringify(detail, (_, x) => typeof x === 'bigint' ? x.toString() : x))
  }

  // Never include a transfer in mandatory progress. Keep failures visible
  // while trying the other fixed destinations from the same accepted journal.
  async function payments() {
    const entries = await journal()
    const results = []
    for (const l of entries.liabilities.filter(l => !l.paid)) {
      const index = l.index.toString()
      try { results.push({ index, ...await settle(new BN(index)) }) }
      catch (error) { results.push({ index, error: String(error) }) }
    }
    for (const r of entries.rebates.filter(r => !r.paid)) {
      const transition = r.transition.toString()
      try { results.push({ transition, ...await collect(new BN(transition)) }) }
      catch (error) { results.push({ transition, error: String(error) }) }
    }
    return results
  }
  return { snapshot, status, ballotAction, recover, settle, collect, payments, successor }
}
