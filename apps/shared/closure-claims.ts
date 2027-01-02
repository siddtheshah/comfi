import { decodeControl, decodeBudget, decodeLiability } from '../../extensions/comfi-mcp/src/rollover.ts'
import { Buffer } from 'buffer'
import { PublicKey, Transaction, TransactionInstruction, type Connection } from '@solana/web3.js'

// Pool's fixed closure tally extension follows the maximum serialized Pool size.
const tallyOffset = (size: number) => size === 905 ? 752 : 672
const HISTORY_SIZE = 96
const TALLY_SIZE = 57
const TALLY_DISCRIMINATOR = Buffer.from([103, 240, 219, 167, 221, 24, 183, 153])
const CHUNK_SIZE = 20

const RECONCILE = Buffer.from([40, 246, 141, 168, 22, 249, 16, 112])
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8)
  new DataView(bytes.buffer, bytes.byteOffset, 8).setBigUint64(0, value, true)
  return bytes
}

// Each transaction resumes the last confirmed cursor. Anyone may finish a
// partial pass, even when proposal or rollover inventory pages are unavailable.
export async function reconcileClosureJournal(
  connection: Pick<Connection, 'getAccountInfo'>,
  programId: PublicKey,
  pool: PublicKey,
  vault: PublicKey,
  send: (transaction: Transaction) => Promise<unknown>,
) {
  const key = (seed: string, ...suffix: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(seed), pool.toBuffer(), ...suffix], programId)[0]
  const meta = (pubkey: PublicKey, isWritable = false) => ({ pubkey, isWritable, isSigner: false })
  const control = key('control')
  const root = await connection.getAccountInfo(pool, 'confirmed')
  if (!root?.owner.equals(programId) || root.data.length !== tallyOffset(root.data.length) + TALLY_SIZE + HISTORY_SIZE ||
      !vault.equals(new PublicKey(root.data.subarray(80, 112)))) throw new Error('Invalid closure pool or vault')
  const requests = new DataView(root.data.buffer, root.data.byteOffset).getBigUint64(180, true)
  let previous = ''
  for (;;) {
    const info = await connection.getAccountInfo(control, 'confirmed')
    if (!info?.owner.equals(programId)) throw new Error('Missing canonical closure control')
    const c = decodeControl(info.data, pool.toBase58())
    if (c.owner !== 'Closure') throw new Error('Closure does not own this pool')
    if (c.journalVerified) return
    const checkpoint = [c.auditedTransition, c.liabilityCursor, c.requestCursor].join('/')
    if (previous === checkpoint) throw new Error('Closure journal did not advance')
    previous = checkpoint
    const keys = [meta(pool, true), meta(control, true), meta(vault)]
    if (c.auditedTransition < c.transition) {
      const transition = u64(c.auditedTransition + 1n)
      const budget = key('budget', transition)
      keys.push(meta(budget), meta(key('rebate', transition)))
      const record = await connection.getAccountInfo(budget, 'confirmed')
      if (record?.data.length) {
        if (!record.owner.equals(programId)) throw new Error('Invalid closure budget owner')
        const b = decodeBudget(record.data, pool.toBase58())
        for (let i = c.liabilityCursor; i < b.end && i < c.liabilityCursor + 4n; i++) {
          const liability = key('liability', u64(i))
          const entry = await connection.getAccountInfo(liability, 'confirmed')
          if (!entry?.owner.equals(programId)) throw new Error('Missing closure liability')
          const l = decodeLiability(entry.data, pool.toBase58())
          if (l.index !== i || l.transition !== b.transition) throw new Error('Invalid closure liability')
          keys.push(meta(liability), meta(new PublicKey(l.request), true))
        }
      }
    } else {
      for (let i = c.requestCursor; i < requests && i < c.requestCursor + 8n; i++) {
        keys.push(meta(key('request', u64(i)), true))
      }
    }
    await send(new Transaction().add(new TransactionInstruction({
      programId, keys, data: Buffer.concat([RECONCILE, u64(c.batch)]),
    })))
  }
}

export async function prepareClosureClaims(
  connection: Pick<Connection, 'getAccountInfo'>,
  programId: PublicKey,
  pool: PublicKey,
  vault: PublicKey,
  headMember: string | null,
  members: ReadonlyMap<string, string | null>,
  send: (transaction: Transaction) => Promise<unknown>,
) {
  const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), pool.toBuffer()], programId)
  for (let start = 0; start <= members.size; start += CHUNK_SIZE) {
    const info = await connection.getAccountInfo(pool, 'confirmed')
    if (!info?.owner.equals(programId)) throw new Error('Pool account missing or owned by another program')
    const TALLY_OFFSET = tallyOffset(info.data.length)
    if (info.data.length !== TALLY_OFFSET + TALLY_SIZE + HISTORY_SIZE) {
      throw new Error('Unsupported pool account size')
    }
    const phase = info.data[TALLY_OFFSET]
    if (phase !== 0 && phase !== 1 && phase !== 2) throw new Error('Invalid closure tally state')
    let next = phase === 2 ? null : phase === 0
      ? headMember
      : new PublicKey(info.data.subarray(TALLY_OFFSET + 17, TALLY_OFFSET + 49)).toBase58()
    const chunk: PublicKey[] = []
    while (next && chunk.length < CHUNK_SIZE) {
      const successor = members.get(next)
      if (successor === undefined) throw new Error('The pool member list is incomplete. Refresh and try again')
      chunk.push(new PublicKey(next))
      next = successor
    }
    if (start === 0) await reconcileClosureJournal(connection, programId, pool, vault, send)
    if (phase === 2) return
    await send(new Transaction().add(new TransactionInstruction({
      programId,
      keys: [
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: false },
        { pubkey: control, isSigner: false, isWritable: true },
        ...chunk.map(pubkey => ({ pubkey, isSigner: false, isWritable: false })),
      ],
      data: TALLY_DISCRIMINATOR,
    })))
    if (next === null) return
  }
  throw new Error('The closure tally did not reach the end of the pool member list')
}
