import { PublicKey, type Connection } from '@solana/web3.js'
import { fromBase58 } from './in-browser-wallet.ts'
import type { Withdrawal } from './governance.ts'

const memberRequest = [251, 85, 121, 205, 56, 201, 12, 177]
const providerRequest = [174, 161, 24, 123, 208, 173, 115, 72]
const settleWithdrawal = [107, 168, 201, 20, 9, 243, 200, 142]

type Cost = { signature: string; payer: string; fee: number; rent?: number }

// Show whole transaction fees, including any bundled instructions. The request
// account's creation rent is separate from the fee paid to validators.
export async function withdrawalHistory(
  connection: Pick<Connection, 'getSignaturesForAddress' | 'getParsedTransactions'>,
  programId: string, request: Withdrawal, vault: string,
) {
  const program = new PublicKey(programId)
  const key = new PublicKey(request.address)
  const rows = await connection.getSignaturesForAddress(key, { limit: 30 }, 'confirmed')
  const signatures = rows.filter(r => !r.err).map(r => r.signature)
  const transactions = signatures.length ? await connection.getParsedTransactions(signatures, {
    commitment: 'confirmed', maxSupportedTransactionVersion: 0,
  }) : []
  if (transactions.length !== signatures.length) throw new Error('Incomplete withdrawal history response.')
  const history: { request?: Cost; rollover?: Cost } = {}
  transactions.forEach((tx, index) => {
    const meta = tx?.meta
    if (!tx || !meta || meta.err) return
    const signature = tx.transaction.signatures[0]
    if (signature !== signatures[index]) throw new Error('Unexpected withdrawal transaction signature.')
    const { accountKeys, instructions } = tx.transaction.message
    const accountIndex = accountKeys.findIndex(a => a.pubkey.equals(key))
    if (accountIndex < 0 || !accountKeys[accountIndex].writable) return
    const payer = accountKeys[0].pubkey.toBase58()
    const cost = { signature, payer, fee: meta.fee }
    for (const [i, outer] of instructions.entries()) {
      const inner = meta.innerInstructions?.find(g => g.index === i)?.instructions ?? []
      for (const ix of [outer, ...inner]) {
        if (!ix.programId.equals(program) || !('data' in ix)) continue
        const data = fromBase58(ix.data)
        const matches = (tag: number[], poolIndex: number, requestIndex: number) =>
          tag.every((v, j) => data[j] === v) && ix.accounts[poolIndex]?.toBase58() === request.pool && ix.accounts[requestIndex]?.equals(key)
        if (matches(memberRequest, 1, 3) || matches(providerRequest, 2, 6)) {
          history.request = { ...cost, rent: meta.postBalances[accountIndex] - meta.preBalances[accountIndex] }
        }
        if (request.status === 'Spent' && request.requiresProposal && matches(settleWithdrawal, 0, 5)
          && ix.accounts[7]?.toBase58() === vault && ix.accounts[8]?.toBase58() === request.recipient
          && inner.some(t => 'parsed' in t && t.program === 'spl-token' && t.parsed.type === 'transfer'
            && t.parsed.info.source === vault && t.parsed.info.destination === request.recipient
            && t.parsed.info.amount === request.amount.toString())) history.rollover = cost
      }
    }
  })
  return history
}
