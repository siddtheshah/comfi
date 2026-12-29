// Design checks for programs/comfi/adrs/0011-bounds.md, before IDL rollout.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ComputeBudgetProgram, PACKET_DATA_SIZE, PublicKey, Transaction, TransactionInstruction,
} from '@solana/web3.js'

const maxTime = (1n << 63n) - 1n
function deadline(start: bigint, duration: bigint, limit: bigint) {
  if (start < 0n || duration < 0n || duration > limit) throw new RangeError('invalid window')
  if (start + duration > maxTime) throw new RangeError('time overflow')
  return start + duration
}

test('ADR 11 recovery covers the latest due boundary even without acquisition', () => {
  const attempt = 900n + 3600n + 7200n + 1800n + 900n
  const win = deadline(100n, 604800n, 604800n)
  const recovery = deadline(win, attempt, 14400n)
  assert.equal(recovery - win, 14400n)
  for (const due of [0n, win - 1n, win]) {
    assert.ok(deadline(due, attempt, 14400n) <= recovery)
  }
  assert.equal(deadline(maxTime - attempt, attempt, attempt), maxTime)
  assert.throws(() => deadline(maxTime - attempt + 1n, attempt, attempt), /time overflow/)
  assert.throws(() => deadline(win, 604801n, 604800n), /invalid window/)
  assert.throws(() => deadline(win, -1n, 604800n), /invalid window/)
})

test('ADR 11 fixed allocations and reference rent including discriminators', () => {
  // Header plus payload. Keep in table order.
  const sizes = [512, 256, 256, 256, 128, 256, 256, 256, 256]
  const payloads = [2 + 24*8 + 6*16, 4*8 + 2, 2*32 + 9*8 + 2,
    7*8 + 2 + 1, 8 + 32 + 1, 8*8 + 4*16 + 1, 4*8 + 4*32 + 1,
    6*8 + 32 + 2, 4*8 + 4*32 + 1]
  const header = 8 + 1 + 1 + 32
  sizes.forEach((size, i) => {
    assert.ok(header + payloads[i] <= size && size <= 10240)
  })
  assert.deepEqual([128, 256, 512].map(size => (size + 128) * 6960),
    [1781760, 2672640, 4454400])
})

test('ADR 11 maximum single-item legacy packet includes sponsorship and compute budget', () => {
  const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
  const tx = new Transaction({ feePayer: key(1), recentBlockhash: key(2).toBase58() })
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
    new TransactionInstruction({
      programId: key(3),
      keys: Array.from({ length: 14 + 12 }, (_, i) => ({
        pubkey: key(i + 4), isSigner: i === 0, isWritable: true,
      })),
      data: Buffer.alloc(64),
    }))
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length
  assert.equal(bytes, 2 * 64 + 1 + 3 + 1 + 29 * 32 + 32 + 1 + 8 + 12 + 3 + 26 + 64)
  assert.ok(bytes <= PACKET_DATA_SIZE)
  assert.ok(bytes + 32 + 1 > PACKET_DATA_SIZE)
})
