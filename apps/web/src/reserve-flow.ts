import { type BlockhashWithExpiryBlockHeight, type Connection, type Transaction } from '@solana/web3.js'
import { estimateAction } from './reserve.ts'
import type { Review, ReviewChoice } from './ReserveReview.tsx'

export async function reviewAction(
  connection: Connection,
  tx: Transaction,
  network: string,
  show: (review: Review | null) => void,
  assertCurrent: () => void,
): Promise<BlockhashWithExpiryBlockHeight> {
  if (!connection) throw new Error('Missing RPC connection for review.')
  if (!tx?.feePayer || !tx.instructions.length) throw new Error('Missing wallet for review.')
  if (!network || !network.trim()) throw new Error('Missing network for review.')
  if (typeof show !== 'function') throw new Error('Missing review presenter.')
  if (typeof assertCurrent !== 'function') throw new Error('Missing wallet session guard.')

  const expectedWallet = tx.feePayer
  let rechecked = false
  let cancelled = false
  try {
    while (true) {
      assertCurrent()
      if (!tx.feePayer?.equals(expectedWallet)) {
        throw new Error('Wallet changed during transaction approval. Retry with the selected wallet.')
      }
      const latest = await connection.getLatestBlockhash()
      assertCurrent()
      if (cancelled) throw new Error('Wallet review cancelled.')
      if (!latest?.blockhash || !Number.isSafeInteger(latest.lastValidBlockHeight) || latest.lastValidBlockHeight <= 0) {
        throw new Error('Invalid blockhash from RPC.')
      }
      tx.recentBlockhash = latest.blockhash
      const reviewed = tx.serializeMessage()
      const action = await estimateAction(connection, tx)
      assertCurrent()
      if (cancelled) throw new Error('Wallet review cancelled.')
      const choice = await new Promise<ReviewChoice>(resolve => show({
        action,
        network,
        rechecked,
        checking: false,
        resolve,
      }))
      assertCurrent()
      if (choice === 'cancel') throw new Error('Wallet review cancelled.')
      if (choice === 'recheck') {
        rechecked = true
        show({
          action,
          network,
          rechecked,
          checking: true,
          resolve: next => {
            if (next === 'cancel') cancelled = true
          },
        })
        continue
      }
      if (choice === 'approve') {
        if (!reviewed.equals(tx.serializeMessage())) throw new Error('Transaction changed during wallet review.')
        if (action.shortfall > 0n || action.balance < action.required) {
          throw new Error('Insufficient SOL for transaction fees and account creation. Deposit SOL and recheck balance.')
        }
        return latest
      }
      throw new Error('Invalid wallet review action.')
    }
  } finally {
    show(null)
  }
}
