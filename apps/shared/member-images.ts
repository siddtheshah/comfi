import { Buffer } from 'buffer'
import { PublicKey, type Connection } from '@solana/web3.js'
import { utils, type AccountsCoder } from '@coral-xyz/anchor'
import type BN from 'bn.js'
import { DISCRIMINATORS, selectMemberImage } from '../../extensions/comfi-mcp/src/rollover.ts'

type MemberProgram = {
  programId: PublicKey
  provider: { connection: Pick<Connection, 'getProgramAccounts'> }
  coder: { accounts: Pick<AccountsCoder, 'decode'> }
}

// Anchor's member.all() only reads the first Borsh image. Use the same
// published cycle as the pool whose linked list the caller is traversing.
export async function publishedMembers(program: MemberProgram, pool: PublicKey, cycle: BN) {
  const version = BigInt(cycle.toString())
  if (version < 0n || version > 0xffffffffffffffffn) throw new RangeError('Invalid pool cycle')
  const members = await program.provider.connection.getProgramAccounts(program.programId, {
    commitment: 'confirmed', filters: [
      { memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Buffer.from(DISCRIMINATORS.Member)) } },
      { memcmp: { offset: 8, bytes: pool.toBase58() } },
    ],
  })
  return members.map(({ pubkey, account }) => {
    if (!account.owner.equals(program.programId)) throw new Error('Invalid member owner')
    const image = selectMemberImage(account.data, version)
    const member = program.coder.accounts.decode<{ pool: PublicKey, wallet: PublicKey, nextMember: PublicKey | null }>('member', Buffer.from(image))
    const [canonical] = PublicKey.findProgramAddressSync(
      [Buffer.from('member'), pool.toBuffer(), member.wallet.toBuffer()], program.programId,
    )
    if (!member.pool.equals(pool) || !pubkey.equals(canonical)) throw new Error('Invalid member identity')
    return { publicKey: pubkey, account: member }
  })
}
