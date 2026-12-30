import { Buffer } from 'buffer'
import { PublicKey, Transaction, TransactionInstruction, type Connection } from '@solana/web3.js'

// Pool's fixed closure tally extension follows the maximum serialized Pool size.
const TALLY_OFFSET = 672
const HISTORY_SIZE = 96
const TALLY_SIZE = 57
const TALLY_DISCRIMINATOR = Buffer.from([103, 240, 219, 167, 221, 24, 183, 153])
const CHUNK_SIZE = 20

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
    if (info.data.length !== TALLY_OFFSET + TALLY_SIZE + HISTORY_SIZE) {
      throw new Error('Unsupported pool account size')
    }
    const phase = info.data[TALLY_OFFSET]
    if (phase === 2) return
    if (phase !== 0 && phase !== 1) throw new Error('Invalid closure tally state')
    let next = phase === 0
      ? headMember
      : new PublicKey(info.data.subarray(TALLY_OFFSET + 17, TALLY_OFFSET + 49)).toBase58()
    const chunk: PublicKey[] = []
    while (next && chunk.length < CHUNK_SIZE) {
      const successor = members.get(next)
      if (successor === undefined) throw new Error('The pool member list is incomplete. Refresh and try again')
      chunk.push(new PublicKey(next))
      next = successor
    }
    await send(new Transaction().add(new TransactionInstruction({
      programId,
      keys: [
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: false },
        { pubkey: control, isSigner: false, isWritable: false },
        ...chunk.map(pubkey => ({ pubkey, isSigner: false, isWritable: false })),
      ],
      data: TALLY_DISCRIMINATOR,
    })))
    if (next === null) return
  }
  throw new Error('The closure tally did not reach the end of the pool member list')
}
