import assert from 'node:assert/strict'
import test from 'node:test'
import BN from 'bn.js'
import { Keypair, PublicKey, type AccountMeta } from '@solana/web3.js'
import { finishWithdrawalOutcomes, indexNewProposals, prepareRollover, rolloverProgressAddress } from '../../shared/rollover-inventory.ts'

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

test('withdrawal scan resumes an old inventory at a page boundary and rejects stale or incomplete input', async () => {
  const snapshot = { currentCycle: new BN(7), nextProposalId: new BN(75), vault: Keypair.generate().publicKey }
  const request = Keypair.generate().publicKey
  const base = { nextUnindexed: new BN(75), unresolvedCount: new BN(75) }
  let cursor = 63
  let retired = 0
  const installation = Keypair.generate().publicKey
  let stale = false
  let missing = false
  let stalled = false
  const program = {
    programId,
    account: {
      rolloverProgress: {
        fetchNullable: async () => base,
        fetch: async () => ({
          ...base, active: true, withdrawalsFunded: null, endingCycle: new BN(stale ? 6 : 7), scanCursor: new BN(cursor),
          scanBound: new BN(75), retainedCount: new BN(cursor - retired),
        }),
      },
      rolloverInventory: { fetch: async () => ({
        ids: Array.from({ length: 64 }, (_, i) => new BN(cursor < 64 ? i : i + 64)),
      }) },
      proposal: { fetchMultiple: async (keys: PublicKey[]) => keys.map((key, index) => {
        assert(key.equals(derive('proposal', u64(cursor + index))))
        if (cursor === 64 && index === 0) return { state: { queued: {} }, action: { invokeAutomation: { installation } } }
        return missing ? null : { state: { executable: {} }, action: { approveWithdrawal: { request } } }
      }) },
    },
    methods: {
      indexRolloverProposals() { throw new Error('Unexpected discovery') },
      failRolloverWithdrawals() { throw new Error('Unexpected shortfall') },
      scanRolloverWithdrawals(page: BN, offset: BN, cycle: BN) {
        assert.equal(page.toNumber(), Math.floor(cursor / 64))
        assert.equal(offset.toNumber(), cursor)
        assert(cycle.eqn(7))
        return { accounts: () => ({ remainingAccounts: (accounts: AccountMeta[]) => {
          assert(accounts.every(account => account.isWritable && !account.isSigner))
          const earlier = cursor >= 64 && cursor - retired < 64
          if (earlier) assert(accounts[0].pubkey.equals(derive('rollover-inventory', u64(0))))
          const metas = accounts.slice(earlier ? 1 : 0)
          assert(metas.length <= 20)
          assert(metas[1].pubkey.equals(cursor === 64 ? installation : request))
          return { signers: () => ({ rpc: async () => {
            const signature = String(cursor)
            if (!stalled) cursor += metas.length / 2
            return signature
          } }) }
        } }) }
      },
    },
  }
  const run = () => prepareRollover(program, pool, snapshot, cranker)
  stale = true
  await assert.rejects(run(), /Inconsistent withdrawal scan/)
  stale = false
  missing = true
  await assert.rejects(run(), /Missing indexed rollover proposal/)
  missing = false
  stalled = true
  await assert.rejects(run(), /Withdrawal scan did not advance/)
  stalled = false
  assert.deepEqual(await run(), ['63', '64', '74'])
  assert.deepEqual(await run(), [])
  cursor = 64
  retired = -1
  await assert.rejects(run(), /Inconsistent withdrawal scan/)
  retired = 2
  assert.deepEqual(await run(), ['64', '66'])
})

test('a collective shortfall restarts at zero, supplies only executable requests and rejects a stalled failure pass', async () => {
  const request = Keypair.generate().publicKey
  const snapshot = { currentCycle: new BN(7), nextProposalId: new BN(2), vault: Keypair.generate().publicKey }
  const base = { nextUnindexed: new BN(2), unresolvedCount: new BN(2) }
  let failed = false
  let stalled = true
  let cursor = 0
  function batch(shortfall: boolean, offset: BN) {
    assert.equal(shortfall, failed)
    assert(offset.isZero())
    return { accounts: () => ({ remainingAccounts: (accounts: AccountMeta[]) => {
      assert.deepEqual(accounts.map(a => a.pubkey), [
        derive('proposal', u64(0)), request, derive('proposal', u64(1)), ...(failed ? [] : [derive('cycle-electorate', u64(6)), request]),
      ])
      return { signers: () => ({ rpc: async () => {
        if (!failed) {
          failed = true
          return 'scan'
        }
        if (!stalled) cursor = 2
        return 'failure'
      } }) }
    } }) }
  }
  const program = {
    programId,
    account: {
      rolloverProgress: {
        fetchNullable: async () => base,
        fetch: async () => ({
          ...base, active: true, endingCycle: snapshot.currentCycle, scanBound: new BN(2),
          scanCursor: new BN(cursor), retainedCount: new BN(0), withdrawalsFunded: failed ? false : null,
        }),
      },
      rolloverInventory: { fetch: async () => ({ ids: [new BN(0), new BN(1)] }) },
      proposal: { fetchMultiple: async () => [{ executable: {} }, { queued: {} }].map(state =>
        ({ state, deadlineCycle: new BN(6), action: { approveWithdrawal: { request } } })) },
    },
    methods: {
      indexRolloverProposals() { throw new Error('Unexpected discovery') },
      scanRolloverWithdrawals: (_page: BN, offset: BN) => batch(false, offset),
      failRolloverWithdrawals: (_page: BN, offset: BN) => batch(true, offset),
    },
  }
  const run = () => prepareRollover(program, pool, snapshot, cranker)
  await assert.rejects(run(), /Withdrawal scan did not advance/)
  stalled = false
  assert.deepEqual(await run(), ['failure'])
  assert.deepEqual(await run(), [])
})

test('payment planning resumes at the confirmed approval and rejects missing or repeated work', async () => {
  const snapshot = { currentCycle: new BN(7), nextProposalId: new BN(4), vault: Keypair.generate().publicKey }
  const request = Keypair.generate().publicKey
  const requester = Keypair.generate().publicKey
  const recipient = Keypair.generate().publicKey
  const base = { nextUnindexed: new BN(4), unresolvedCount: new BN(2) }
  let head: BN | null = new BN(3)
  let stalled = true
  let missing = true
  const program = {
    programId,
    account: {
      rolloverProgress: {
        fetchNullable: async () => base,
        fetch: async () => ({
          ...base, active: true, endingCycle: snapshot.currentCycle, scanCursor: new BN(4),
          scanBound: new BN(4), retainedCount: new BN(2), withdrawalsFunded: true,
          phase: head ? { payments: {} } : {}, nextPayment: head,
        }),
      },
      rolloverInventory: { fetch: async () => { throw new Error('Unexpected inventory read') } },
      proposal: { fetchMultiple: async () => [
        missing ? null : { state: { executable: {} }, action: { approveWithdrawal: { request } } },
      ] },
      withdrawalRequest: { fetch: async () => ({ requester, recipient, installation: null }) },
    },
    methods: {
      indexRolloverProposals() { throw new Error('Unexpected indexing') },
      scanRolloverWithdrawals() { throw new Error('Unexpected scan') },
      failRolloverWithdrawals() { throw new Error('Unexpected shortfall') },
      rollCycle: () => ({ accounts: (keys: Record<string, PublicKey>) => ({
        remainingAccounts: (accounts: AccountMeta[]) => {
          assert(keys.cycleElectorate.equals(derive('cycle-electorate', u64(7))))
          assert.deepEqual(accounts.slice(0, 4).map(a => a.pubkey), [
            derive('proposal', u64(head!.toNumber())), request, requester, recipient,
          ])
          assert(accounts.slice(0, 4).every(a => a.isWritable && !a.isSigner))
          return { signers: () => ({ rpc: async () => {
            const signature = head!.toString()
            if (!stalled) head = head!.isZero() ? null : new BN(0)
            return signature
          } }) }
        },
      }) }),
    },
  }
  const run = () => prepareRollover(program, pool, snapshot, cranker)
  await assert.rejects(run(), /Missing executable withdrawal approval/)
  missing = false
  await assert.rejects(run(), /Invalid rollover payment cursor/)
  stalled = false
  assert.deepEqual(await run(), ['3', '0'])
  assert.deepEqual(await run(), [])
})

test('outcomes resume after a lost confirmation without allocating a duplicate vote', async () => {
  const request = Keypair.generate().publicKey
  let head: BN | null = new BN(3)
  let closing = false
  let missing = false
  let stalled = false
  const submitted: Array<Record<string, PublicKey | null>> = []
  const program = {
    programId,
    account: {
      rolloverProgress: { fetch: async () => ({
        phase: head ? { outcomes: {} } : {}, active: !!head, endingCycle: new BN(7),
        nextFailure: head, upperBound: new BN(4),
      }) },
      proposal: { fetch: async () => ({ action: missing ? {} : { approveWithdrawal: { request } } }) },
      pool: { fetch: async () => ({
        currentCycle: new BN(8), nextProposalId: new BN(4 + submitted.length), isClosing: closing,
      }) },
    },
    methods: {
      recordWithdrawalFailure: () => ({
        accounts: (keys: Record<string, PublicKey | null>) => ({
          signers: () => ({
            rpc: async () => {
              submitted.push(keys)
              if (!stalled) head = head?.eqn(3) ? new BN(0) : null
              if (submitted.length === 1) throw new Error('Confirmation lost')
              return 'confirmed'
            },
          }),
        }),
      }),
    },
  }
  const run = () => finishWithdrawalOutcomes(program, pool, cranker)
  await assert.rejects(run, { message: 'Confirmation lost' })
  assert.deepEqual(await run(), ['confirmed'])
  assert.deepEqual(await run(), [])
  assert.equal(submitted.length, 2)
  for (const [index, keys] of submitted.entries()) {
    assert(keys.approval?.equals(derive('proposal', u64(index ? 0 : 3))))
    assert(keys.successor?.equals(derive('proposal', u64(4 + index))))
    assert(keys.request?.equals(request))
  }
  head = new BN(4)
  await assert.rejects(run, { message: 'Invalid withdrawal failure cursor' })
  head = new BN(1)
  missing = true
  await assert.rejects(run, { message: 'Missing failed withdrawal request' })
  assert.equal(submitted.length, 2)
  missing = false
  closing = stalled = true
  await assert.rejects(run, { message: 'Invalid withdrawal failure cursor' })
  assert.equal(submitted[2].successor, null)
})
