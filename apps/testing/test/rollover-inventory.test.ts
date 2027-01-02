import assert from 'node:assert/strict'
import test from 'node:test'
import BN from 'bn.js'
import { Keypair, PublicKey, type AccountMeta } from '@solana/web3.js'
import { indexNewProposals, runRollover, rolloverProgressAddress } from '../../shared/rollover-inventory.ts'

const pool = Keypair.generate().publicKey
const programId = Keypair.generate().publicKey
const cranker = Keypair.generate()
const derive = (seed: string, ...suffix: Buffer[]) => PublicKey.findProgramAddressSync(
  [Buffer.from(seed), pool.toBuffer(), ...suffix], programId,
)[0]
const u64 = (id: number) => new BN(id).toArrayLike(Buffer, 'le', 8)

function fixture(next: number, count: number, stalled = false) {
  const batches: number[][] = []
  const program = {
    programId,
    account: { rolloverProgress: { fetchNullable: async (key: PublicKey) => {
      assert(key.equals(derive('rollover')))
      return next === 0 ? null : { nextUnindexed: new BN(next), unresolvedCount: new BN(count) }
    } } },
    methods: {
      indexRolloverProposals(page: BN) {
        assert.equal(page.toNumber(), Math.floor(count / 64))
        return { accounts(keys: Record<string, PublicKey>) {
          assert(keys.inventory.equals(derive('rollover-inventory', u64(page.toNumber()))))
          assert(keys.cranker.equals(cranker.publicKey))
          assert(keys.progress.equals(rolloverProgressAddress(programId, pool)))
          return { remainingAccounts(accounts: AccountMeta[]) {
            accounts.forEach((meta, offset) => {
              assert(meta.pubkey.equals(derive('proposal', u64(next + offset))))
              assert(!meta.isSigner && !meta.isWritable)
            })
            return { signers: () => ({ rpc: async () => {
              batches.push([next, accounts.length])
              if (!stalled) {
                next += accounts.length
                count += accounts.length
              }
              return String(batches.length)
            } }) }
          } }
        } }
      },
    },
  }
  return { batches, run: (bound: BN) => indexNewProposals(program, pool, bound, cranker) }
}

test('inventory resumes with retired IDs, splits pages and skips confirmed work', async () => {
  const fresh = fixture(0, 0)
  assert.deepEqual(await fresh.run(new BN(0)), [])
  assert.deepEqual(await fresh.run(new BN(1)), ['1'])
  const resumed = fixture(71, 63)
  assert.deepEqual(await resumed.run(new BN(94)), ['1', '2', '3'])
  assert.deepEqual(resumed.batches, [[71, 1], [72, 20], [92, 2]])
  assert.deepEqual(await resumed.run(new BN(94)), [])
})

test('inventory rejects invalid counters, stale plans and stalled confirmations', async () => {
  for (const bound of [new BN(-1), new BN(1).shln(64)]) {
    await assert.rejects(fixture(0, 0).run(bound), /Inventory counters must be unsigned 64-bit integers/)
  }
  await assert.rejects(fixture(2, 3).run(new BN(4)), /Inconsistent rollover inventory/)
  await assert.rejects(fixture(3, 2).run(new BN(2)), /Inconsistent rollover inventory/)
  await assert.rejects(fixture(0, 0, true).run(new BN(1)), /Rollover inventory did not advance/)
})

const address = () => Keypair.generate().publicKey
const vault = address(), request = address(), recipient = address(), requester = address()
const zero = new BN(0), cycle = new BN(7), transition = new BN(5)
const snapshot = { currentCycle: cycle, nextProposalId: new BN(2), vault }
const proposalKey = (id: number) => derive('proposal', u64(id))
const receipt = (id: number) => derive('receipt', u64(5), u64(id))

function boundary(phase: string) {
  const proposals = [0, 1].map(id => ({
    id: new BN(id), state: { executable: {} }, action: { approveWithdrawal: { request } },
    executableCycle: cycle, executableAfter: zero,
    terms: { group: { budget: {} }, policy: {}, runtime: {
      transition, expiry: new BN(200), firstEligible: cycle, disposition: { pending: {} } as Record<string, object>,
    } },
  }))
  const current = { ...snapshot, headMember: null, isLocked: false }
  const control = {
    schema: 1, pool, phase: { [phase]: {} }, endingCycle: cycle, owner: { rollover: {} } as Record<string, object>, transition,
    batch: new BN(9), liabilityTail: new BN(10),
  }
  const progress = {
    pool, phase: control.phase, endingCycle: cycle, upperBound: snapshot.nextProposalId, active: true,
    nextUnindexed: snapshot.nextProposalId, unresolvedCount: new BN(2), planNext: null, nextFailure: zero,
    scanCursor: zero, retainedCount: zero, scanBound: new BN(2), workCursor: zero, pendingOperations: zero,
    locked: false, cutoff: new BN(100), reservedRebate: new BN(1), stagedPool: Buffer.alloc(0),
  }
  const clock = Buffer.alloc(40)
  clock.writeBigInt64LE(100n, 32)
  const images = { pool: current, control, rolloverProgress: progress }
  const account = {
    proposal: { fetch: async (key: PublicKey) => proposals.find(p => key.equals(proposalKey(p.id.toNumber()))) },
    rolloverInventory: { fetch: async () => ({ ids: [zero, new BN(1)] }) },
    withdrawalRequest: { fetch: async () => ({ requester, recipient }) },
    budget: { fetch: async () => ({ end: new BN(11), decision: { accepted: {} } as Record<string, object> }) },
  }
  const connection = {
    getMultipleAccountsInfo: async () => [0, 1, 2, 3].map(i => ({ owner: programId, data: i === 3 ? clock : Buffer.alloc(0) })),
    getAccountInfo: async (_key: PublicKey): Promise<{ owner: PublicKey, data: Buffer } | null> => null,
  }
  const submissions: any[] = []
  const handler = { send: async (_tx: any): Promise<void> => { throw new Error('No handler') } }
  function method(name: string, expected: any) {
    const tx: any = { name, expected }
    return {
      accounts(keys: any) { tx.keys = keys; return this },
      signers(keys: Keypair[]) { tx.signer = keys[0]; return this },
      remainingAccounts(metas: AccountMeta[]) { tx.metas = metas; return this },
      preInstructions() { return this },
      async rpc() {
        submissions.push(tx)
        assert(tx.keys.control.equals(derive('control')))
        assert(tx.expected.batch.eq(control.batch))
        assert(tx.expected.cycle.eq(cycle))
        assert.deepEqual(tx.expected.phase, control.phase)
        await handler.send(tx)
        return name
      },
    }
  }
  const program = {
    programId, account, provider: { connection },
    coder: { accounts: { decode: (name: string, _data: Buffer): object => ({ ...images[name as keyof typeof images] }) } },
    methods: {
      rollCycle: (expected: any) => method('roll', expected),
      attemptAutomation: (expected: any) => method('attempt', expected),
      tallyProposalCycle: (_page: BN, _cursor: BN, expected: any) => method('tally', expected),
      scanRolloverWithdrawals: (_page: BN, _cursor: BN, expected: any) => method('scan', expected),
      recordWithdrawalFailure: (expected: any) => method('outcome', expected),
    },
  }
  const advance = (phase: string) => {
    progress.phase = control.phase = { [phase]: {} }
    control.batch = control.batch.addn(1)
    if (phase === 'completed') {
      progress.active = false
      current.currentCycle = cycle.addn(1)
      control.owner = { open: {} }
    }
  }
  const run = (signer = cranker, options = {}) => runRollover(program as any, pool, snapshot, signer, options)
  return { run, program, account, current, control, progress, clock, proposals, submissions, advance, handler }
}

test('uncertain outcome resumes from committed cursor and another wallet publishes exactly once', async () => {
  const b = boundary('outcomes')
  b.handler.send = async tx => {
    assert.equal(tx.name, 'outcome')
    assert(tx.keys.approval.equals(proposalKey(0)))
    assert(tx.keys.request.equals(request))
    assert.equal(tx.keys.successor, undefined)
    b.advance('completion')
    throw new Error('Confirmation lost')
  }
  const first = await b.run(cranker, { maxBatches: 1 })
  assert.equal(first.reconciled, 1)
  assert.equal(first.published, false)
  const last = Keypair.generate()
  b.handler.send = async tx => {
    assert(tx.signer === last)
    assert.deepEqual(tx.metas, [{ pubkey: derive('rebate', u64(5)), isWritable: true, isSigner: false }])
    b.advance('completed')
  }
  assert.equal((await b.run(last)).published, true)
  assert.equal((await b.run()).published, true)
  assert.equal(b.submissions.length, 2)
})

test('an unrelated payment changing only the batch cannot reconcile an unconfirmed outcome', async () => {
  const b = boundary('outcomes')
  b.handler.send = async () => {
    b.control.batch = b.control.batch.addn(1)
    throw new Error('Confirmation lost')
  }
  await assert.rejects(b.run(), { message: 'Confirmation lost' })
  b.handler.send = async () => {}
  await assert.rejects(b.run(), /Confirmed rollover batch did not advance at 7\/5\/outcomes/)
  b.progress.nextFailure = new BN(2)
  await assert.rejects(b.run(), { message: 'Invalid withdrawal failure cursor' })
  b.current.currentCycle = new BN(6)
  await assert.rejects(b.run(), { message: 'Inconsistent rollover checkpoint' })
})

test('staging uses the complete ordered budget, its append cursor and distinct result suffixes', async () => {
  for (const phase of ['budget', 'budgetResults']) {
    for (const accepted of [false, true]) {
      const b = boundary(phase)
      b.progress.workCursor = new BN(1)
      b.account.budget.fetch = async () => ({ end: new BN(11), decision: { [accepted ? 'accepted' : 'shortfall']: {} } })
      b.handler.send = async tx => {
        const suffix = phase === 'budget' ? [request, derive('liability', u64(11)), recipient, requester]
          : accepted ? [] : [request]
        assert.deepEqual(tx.metas.map((m: AccountMeta) => m.pubkey), [
          derive('rollover-inventory', u64(0)), proposalKey(1), derive('budget', u64(5)), receipt(1), ...suffix,
        ])
        b.advance('members')
      }
      assert.deepEqual((await b.run(cranker, { maxBatches: 1 })).txs, ['roll'])
    }
  }
})

test('scan compacts across pages and allocates receipt plus ticket for an immediately passing vote', async () => {
  const b = boundary('proposals')
  b.current.nextProposalId = b.progress.upperBound = b.progress.nextUnindexed = b.progress.scanBound = new BN(65)
  b.progress.scanCursor = new BN(64)
  Object.assign(b.progress, { governanceVoters: 2, executionDelay: zero, timelockSeconds: zero })
  const installation = address()
  Object.assign(b.proposals[0], {
    action: { invokeAutomation: { installation } }, state: { queued: {} }, votingCycle: cycle, deadlineCycle: cycle,
    yesVotes: 2, noVotes: 0, voteThreshold: 5001, terms: { group: { independent: {} }, runtime: { firstEligible: null }, policy: {} },
  })
  Object.assign(b.account, { automationInstallation: { fetch: async () => ({ governance: { timelockSeconds: zero } }) } })
  b.handler.send = async tx => {
    assert.equal(tx.name, 'scan')
    assert.deepEqual(tx.metas.map((m: AccountMeta) => m.pubkey), [
      derive('rollover-inventory', u64(0)), proposalKey(0), installation, receipt(0), installation,
    ])
    assert(tx.metas.every((m: AccountMeta) => m.isWritable && !m.isSigner))
    b.advance('actions')
  }
  await runRollover(b.program as any, pool, b.current, cranker, { maxBatches: 1 })
  assert.equal(b.submissions.length, 1)
})

test('persistent provider failure leaves the cursor pending and still resolves an unrelated installation', async () => {
  const b = boundary('effects')
  const instances = [address(), address()]
  const installations = instances.map(k => derive('automation_installation', k.toBuffer()))
  b.proposals.forEach((p, i) => Object.assign(p, { action: { uninstallAutomation: { installation: installations[i] } } }))
  Object.assign(b.account, { automationInstallation: { fetch: async (key: PublicKey) => ({
    pool, instance: instances[installations.findIndex(k => k.equals(key))],
  }) } })
  b.handler.send = async tx => {
    assert.equal(tx.name, 'attempt')
    assert.equal(tx.signer, undefined)
    if (tx.keys.installation.equals(installations[0])) throw new Error('Provider offline')
    b.proposals[1].terms.runtime.disposition = { executed: {} }
    throw new Error('Confirmation lost')
  }
  const first = await b.run()
  assert.equal(first.waiting, true)
  assert.equal(first.reconciled, 1)
  assert.deepEqual(first.errors, ['Proposal 0: Error: Provider offline'])
  assert.equal(b.submissions.length, 2)
  b.clock.writeBigInt64LE(200n, 32)
  b.handler.send = async tx => {
    assert(tx.keys.installation.equals(installations[0]))
    assert.deepEqual(tx.metas, [])
    b.proposals[0].terms.runtime.disposition = { failed: {} }
  }
  assert.deepEqual((await b.run(Keypair.generate(), { maxBatches: 1 })).txs, ['attempt'])
  assert.equal(b.submissions.length, 3)
})

test('single-batch planning and staged member writes distinguish consecutive Members checkpoints', async () => {
  const b = boundary('members')
  const first = address(), second = address()
  const staged = { headMember: first, rolloverCursor: null, rolloverPrevMember: null }
  b.progress.stagedPool = Buffer.from([1])
  const decode = b.program.coder.accounts.decode
  b.program.coder.accounts.decode = (name, data) => {
    if (name === 'pool' && data.length) return staged
    if (name === 'member') {
      assert.equal(data[151], 1, 'read the staged image at N+1')
      return { pool, nextMember: data[152] ? second : null }
    }
    return decode(name, data)
  }
  b.program.provider.connection.getAccountInfo = async key => {
    const data = Buffer.alloc(662)
    const tag = Buffer.from([54, 19, 162, 21, 29, 166, 17, 198])
    tag.copy(data)
    data.writeBigUInt64LE(8n, 317)
    tag.copy(data, 325)
    data[325 + 151] = 1
    data[325 + 152] = Number(key.equals(first))
    return { owner: programId, data }
  }
  b.handler.send = async tx => {
    const step = b.submissions.length
    assert.deepEqual(tx.metas.map((m: AccountMeta) => m.pubkey), step === 2 ? [first] : [first, second])
    if (step === 1) {
      assert(tx.metas.every((m: AccountMeta) => !m.isWritable))
      Object.assign(b.progress, { plannedOperations: new BN(3) })
    } else if (step === 2) {
      Object.assign(staged, { rolloverCursor: second, rolloverPrevMember: first })
      b.progress.pendingOperations = new BN(1)
    } else if (step === 3) {
      assert(tx.metas.every((m: AccountMeta) => m.isWritable))
      b.advance('completion')
      return
    }
    b.advance('members')
  }
  const plan = await b.run(cranker, { maxBatches: 1 })
  assert.deepEqual(plan.txs, ['roll'])
  // Start the next call at the first write and stop after processing one link.
  assert.deepEqual((await b.run(cranker, { chunkSize: 1, allChunks: false })).txs, ['roll'])
  assert.deepEqual((await b.run(Keypair.generate(), { chunkSize: 1, maxBatches: 1 })).txs, ['roll'])
})

test('closure tally resumes from the next staged link after an uncertain confirmation', async () => {
  const b = boundary('closure')
  const first = address(), second = address()
  Object.assign(b.progress, { planNext: first })
  const decode = b.program.coder.accounts.decode
  b.program.coder.accounts.decode = (name, data) => name === 'member'
    ? { pool, nextMember: data[151] ? second : null } : decode(name, data)
  b.program.provider.connection.getAccountInfo = async key => {
    const data = Buffer.alloc(662)
    data.set([54, 19, 162, 21, 29, 166, 17, 198])
    data[151] = Number(key.equals(first))
    return { owner: programId, data }
  }
  b.handler.send = async tx => {
    assert.equal(tx.metas.length, 1)
    assert.equal(tx.metas[0].isWritable, false)
    if (b.submissions.length === 1) {
      assert(tx.metas[0].pubkey.equals(first))
      Object.assign(b.progress, { planNext: second, pendingOperations: new BN(1) })
      b.advance('closure')
      throw new Error('Confirmation lost')
    }
    assert(tx.metas[0].pubkey.equals(second))
    b.advance('completion')
  }
  const result = await b.run(cranker, { chunkSize: 1, maxBatches: 2 })
  assert.equal(result.reconciled, 1)
  assert.deepEqual(result.txs, ['roll'])
})

test('tally precedes resolution and refuses missing cycles or invalid member evidence', async () => {
  const b = boundary('proposals')
  const tally = { completed: 0, nextMember: null, available: zero, turnoutBps: 6000 }
  const p = b.proposals[0]
  Object.assign(p, { state: { open: {} }, votingCycle: cycle.subn(1), deadlineCycle: cycle, terms: { ...p.terms, tally } })
  await assert.rejects(b.run(), /Missing proposal voting cycle/)
  tally.completed = 1
  Object.assign(b.current, { headMember: requester })
  await assert.rejects(b.run(), /Invalid voting member owner/)
  b.current.headMember = null
  b.handler.send = async tx => {
    assert.equal(tx.name, 'tally')
    assert.deepEqual(tx.metas.map((m: AccountMeta) => m.pubkey), [proposalKey(0)])
    Object.assign(b.progress, { tallyBatches: new BN(1) })
  }
  await b.run(cranker, { maxBatches: 1 })
})
