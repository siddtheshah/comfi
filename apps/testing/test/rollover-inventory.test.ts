import assert from 'node:assert/strict'
import test from 'node:test'
import BN from 'bn.js'
import { Keypair, PublicKey, type AccountMeta } from '@solana/web3.js'
import { indexNewProposals, rolloverProgressAddress } from '../../shared/rollover-inventory.ts'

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
