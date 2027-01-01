import { Buffer } from 'buffer'
import { PublicKey, type Connection, type ParsedTransactionWithMeta } from '@solana/web3.js'
import { fromBase58 } from './in-browser-wallet.ts'
import { depositDiscriminator, joinPoolDiscriminator } from './membership.ts'

export type DepositEvent = {
  id: string
  signature: string
  member: string
  wallet: string
  amount: bigint
  kind: 'Deposit' | 'Joined with deposit' | 'Pool creation deposit'
  blockTime: number | null
}

type DepositHistoryPage = { events: DepositEvent[]; before?: string; unavailable: number }

const PAGE_SIZE = 20
// Anchor instruction layouts, with account positions indexed from zero.
const fundingInstructions = [
  { kind: 'Deposit', tag: depositDiscriminator, pool: 2, member: 3, vault: 5, amountOffset: 8, minimumLength: 16 },
  { kind: 'Joined with deposit', tag: joinPoolDiscriminator, pool: 2, member: 5, vault: 4, amountOffset: 8, minimumLength: 80 },
  // Historical sponsored_join_pool transactions used the same deposit layout as join_pool.
  { kind: 'Joined with deposit', tag: [175, 77, 215, 6, 158, 231, 122, 100], pool: 2, member: 5, vault: 4, amountOffset: 8, minimumLength: 80 },
  { kind: 'Pool creation deposit', tag: [233, 146, 209, 142, 207, 104, 64, 188], pool: 4, member: 8, vault: 6, amountOffset: 28, minimumLength: 165 },
] as const

function transactionDeposits(
  transaction: ParsedTransactionWithMeta,
  signature: string,
  program: PublicKey,
  pool: PublicKey,
  vault: PublicKey,
): DepositEvent[] {
  if (transaction.meta?.err) return []
  if (transaction.transaction.signatures[0] !== signature) throw new Error('Deposit history transaction did not match its signature.')
  const events: DepositEvent[] = []
  const inner = transaction.meta?.innerInstructions ?? []
  transaction.transaction.message.instructions.forEach((outer, index) => {
    const instructions = [outer, ...(inner.find(group => group.index === index)?.instructions ?? [])]
    instructions.forEach((instruction, position) => {
      if (!instruction.programId.equals(program) || !('data' in instruction)) return
      const { accounts } = instruction
      const bytes = Buffer.from(fromBase58(instruction.data))
      const layout = fundingInstructions.find(candidate =>
        bytes.length >= candidate.minimumLength && candidate.tag.every((value, i) => bytes[i] === value)
      )
      if (!layout || !accounts[layout.pool]?.equals(pool) || !accounts[layout.vault]?.equals(vault)) return
      const wallet = accounts[0]
      const [member] = PublicKey.findProgramAddressSync([Buffer.from('member'), pool.toBuffer(), wallet.toBuffer()], program)
      if (!accounts[layout.member]?.equals(member)) throw new Error('Deposit history transaction has an invalid member account.')
      const amount = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(layout.amountOffset, true)
      if (amount === 0n) return

      events.push({
        id: `${signature}:${index}:${position}`,
        signature,
        member: member.toBase58(),
        wallet: wallet.toBase58(),
        amount,
        kind: layout.kind,
        blockTime: transaction.blockTime ?? null,
      })
    })
  })
  return events
}

export async function fetchDepositHistory(
  connection: Pick<Connection, 'getSignaturesForAddress' | 'getParsedTransactions'>,
  programId: string,
  poolAddress: string,
  vaultAddress: string,
  before?: string,
): Promise<DepositHistoryPage> {
  const program = new PublicKey(programId)
  const pool = new PublicKey(poolAddress)
  const vault = new PublicKey(vaultAddress)
  const rows = await connection.getSignaturesForAddress(pool, { before, limit: PAGE_SIZE }, 'confirmed')
  const signatures = rows.filter(row => !row.err).map(row => row.signature)
  const transactions = signatures.length
    ? await connection.getParsedTransactions(signatures, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
    : []
  if (transactions.length !== signatures.length) throw new Error('Incomplete deposit history response.')
  let unavailable = 0
  const events = transactions.flatMap((transaction, i) => {
    if (!transaction?.meta) {
      unavailable += 1
      return []
    }
    return transactionDeposits(transaction, signatures[i], program, pool, vault)
  })
  return { events, unavailable, before: rows.length === PAGE_SIZE ? rows.at(-1)?.signature : undefined }
}
