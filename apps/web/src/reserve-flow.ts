import { type BlockhashWithExpiryBlockHeight, type Connection, type Transaction } from '@solana/web3.js'
import { estimateAction, personalFunds, prepareSwap, reserveLimits } from './reserve.ts'
import type { Review } from './ReserveReview.tsx'

type Choice = Parameters<Review['resolve']>[0]
type Submit = (tx: Transaction, latest: BlockhashWithExpiryBlockHeight, expiresAt: number, record: (signature: string) => void) => Promise<string>

async function reconcile(connection: Connection, key: string) {
  const pending = localStorage.getItem(key)
  if (!pending) return
  const { signature, lastValidBlockHeight } = JSON.parse(pending)
  const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0]
  if (status?.err) {
    localStorage.removeItem(key)
    throw new Error('Previous swap failed. Review your balances and retry.')
  }
  if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized' ||
      (!status && await connection.getBlockHeight('finalized') > lastValidBlockHeight)) {
    localStorage.removeItem(key)
    return
  }
  throw new Error('Previous swap is awaiting confirmation. Check ' + signature + ' before retrying.')
}

export async function reviewAction(
  connection: Connection, tx: Transaction, program: string, network: string,
  show: (review: Review | null) => void, submitSwap: Submit, assertCurrent: () => void,
) {
  if (!tx.feePayer) throw new Error('Missing wallet for review.')
  const wallet = tx.feePayer
  const key = 'comfi:reserve:' + network + ':' + wallet.toBase58()
  const pending = key + ':pending'
  await reconcile(connection, pending)
  let preferences: Review['preferences'] = JSON.parse(localStorage.getItem(key) ?? '{"percent":"2","target":"0.002"}')
  const estimate = async () => {
    const latest = await connection.getLatestBlockhash()
    tx.recentBlockhash = latest.blockhash
    return { latest, action: await estimateAction(connection, tx) }
  }
  const initial = await estimate()
  let action = initial.action
  const ask = async (extra: Partial<Pick<Review, 'quote' | 'confirmed'>> = {}) => {
    assertCurrent()
    const choice = await new Promise<Choice>(resolve => show({ action, network, preferences, resolve, ...extra }))
    show(null)
    assertCurrent()
    if (choice === 'cancel') throw new Error('Wallet review cancelled.')
    return choice
  }

  const choice = await ask()
  if (choice === 'approve' && action.balance >= action.required) return initial.latest
  const url = import.meta.env.VITE_RESERVE_QUOTE_URL
  if (!url || choice === 'approve') throw new Error('Deposit SOL directly to continue.')
  const funds = await personalFunds(connection, program, action)
  const limits = reserveLimits(action, funds.available, choice.percent, choice.target)
  preferences = choice
  localStorage.setItem(key, JSON.stringify(choice))
  const swapBlock = await connection.getLatestBlockhash()
  const { mint, source } = funds
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      network, wallet, source, inputMint: mint, outputMint: 'SOL', blockhash: swapBlock.blockhash,
      maxInput: String(limits.maxInput), minOutput: String(limits.minOutput), maxOutput: String(limits.maxOutput),
    }),
  })
  if (!response.ok || response.status === 204) throw new Error('No eligible swap. Revise the cap or deposit SOL directly.')
  const swap = prepareSwap({ ...limits, wallet, mint, source, blockhash: swapBlock.blockhash }, await response.json())
  const fee = (await connection.getFeeForMessage(swap.tx.compileMessage())).value
  if (!fee || !Number.isSafeInteger(fee) || fee < 0) throw new Error('Invalid swap network fee.')
  if (await ask({ quote: { ...swap, fee: BigInt(fee), source: source.toBase58() } }) !== 'approve') throw new Error('Swap not approved.')
  const fresh = await personalFunds(connection, program, action)
  if (!fresh.mint.equals(mint) || fresh.available < swap.input || BigInt(await connection.getBalance(wallet)) !== action.balance) {
    throw new Error('Wallet funds changed. Review the action again.')
  }
  await submitSwap(swap.tx, swapBlock, swap.expiresAt, signature => {
    localStorage.setItem(pending, JSON.stringify({ signature, lastValidBlockHeight: swapBlock.lastValidBlockHeight }))
  })
  localStorage.removeItem(pending)
  await personalFunds(connection, program, action)
  const refreshed = await estimate()
  action = refreshed.action
  if (await ask({ confirmed: true }) !== 'approve' || action.balance < action.required) throw new Error('Action not approved.')
  return refreshed.latest
}
