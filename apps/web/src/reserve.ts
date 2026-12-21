import { Buffer } from 'buffer'
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, type Connection } from '@solana/web3.js'
import { fetchDeploymentUsdcMint } from './in-browser-wallet.ts'
import { TOKEN_PROGRAM, tokenAddress } from './pool-setup.ts'
import { sha256 } from './user-account.ts'

// Account index and allocated bytes (including discriminator) from the Anchor
// SPACE constants. Simulation alone cannot price creation for an unfunded payer.
const allocations: Record<string, [number, number][]> = {
  create_user: [[2, 102], [3, 74], [4, 107]],
  create_pool: [[4, 616], [5, 165], [7, 317]],
  join_pool: [[5, 317]], deposit: [],
  execute_admit_member: [[5, 317]],
  create_proposal: [[3, 201]], vote: [[4, 74]],
  execute_spender_limit: [[4, 97]], execute_automation_spender_limit: [[6, 97]],
  create_deployer: [[1, 495]], deploy_automation: [[3, 692]],
  publish_automation_deployer: [[5, 464]], prepare_automation_installation: [[7, 493]],
  stage_automation_spec: [[2, 1577]], execute_configure_automation_vault: [[4, 154]],
  fund_automation_vault: [],
}
const tags = Promise.all(Object.keys(allocations).map(async name => ({
  name, tag: Buffer.from((await sha256(Buffer.from('global:' + name))).slice(0, 8)),
})))

function atomic(value: number | null, minimum = 0) {
  if (value === null || !Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid SOL estimate from RPC.')
  return BigInt(value)
}

export async function estimateAction(connection: Connection, tx: Transaction) {
  if (!tx.feePayer || !tx.instructions.length) throw new Error('Missing action or wallet.')
  const wallet = tx.feePayer
  let source: PublicKey | undefined
  let contribution = 0n, enrollment = 0n, transfer = 0n
  const accounts = new Map<string, number>()
  for (const ix of tx.instructions) {
    const name = (await tags).find(({ tag }) => tag.equals(Buffer.from(ix.data.subarray(0, 8))))?.name
    if (!name) continue
    for (const [index, size] of allocations[name]) accounts.set(ix.keys[index].pubkey.toBase58(), size)
    const amount = (offset: number) => new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.length).getBigUint64(offset, true)
    if (name === 'fund_automation_vault') transfer += amount(8)
    if (['join_pool', 'deposit', 'create_pool'].includes(name)) {
      if (source || !ix.keys[0].pubkey.equals(wallet)) throw new Error('Expected a single personal contribution.')
      source = ix.keys[name === 'create_pool' ? 2 : name === 'join_pool' ? 3 : 4].pubkey
      contribution = amount(name === 'create_pool' ? 28 : 8)
      if (name === 'create_pool') enrollment = amount(36)
    }
  }
  const sizes = [...accounts.values()]
  const rentFor = async (size: number) => atomic(await connection.getMinimumBalanceForRentExemption(size), 1)
  const [feeResult, balanceResult, floor, existing] = await Promise.all([
    connection.getFeeForMessage(tx.compileMessage()), connection.getBalance(wallet), rentFor(0),
    accounts.size ? connection.getMultipleAccountsInfo([...accounts.keys()].map(key => new PublicKey(key))) : [],
  ])
  if (existing.length !== sizes.length) throw new Error('Incomplete account rent estimate.')
  const rents = await Promise.all(sizes.map((size, i) => existing[i]?.data.length ? 0n : rentFor(size)))
  const rent = rents.reduce((sum, value) => sum + value, 0n)
  const fee = atomic(feeResult.value, 1)
  const balance = atomic(balanceResult)
  const cost = fee + rent + transfer
  return { wallet, source, contribution, enrollment, transfer, fee, rent, balance, cost, required: cost + floor }
}
export type Estimate = Awaited<ReturnType<typeof estimateAction>>

export async function personalFunds(connection: Connection, program: string, action: Estimate) {
  const mint = new PublicKey(await fetchDeploymentUsdcMint(connection, program))
  const source = action.source ?? tokenAddress(action.wallet, mint)
  const account = await connection.getAccountInfo(source)
  if (!account?.owner.equals(TOKEN_PROGRAM) || account.data.length !== 165 || account.data[108] !== 1 ||
      !mint.equals(new PublicKey(account.data.subarray(0, 32))) ||
      !action.wallet.equals(new PublicKey(account.data.subarray(32, 64)))) {
    throw new Error('A personal USDC account is required. Deposit SOL directly instead.')
  }
  const data = account.data
  const balance = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true)
  const available = balance - action.contribution - action.enrollment
  if (available < 0n) throw new Error('Insufficient USDC for the full contribution and fees.')
  return { mint, source, available }
}

export function reserveLimits(action: Estimate, available: bigint, percent: string, target: string) {
  if (!/^(?:[1-5]|0?\.\d{1,2}|[1-4]\.\d{1,2})$/.test(percent) || Number(percent) <= 0 ||
      !/^0\.\d{1,9}$/.test(target) || Number(target) <= 0 || Number(target) > 0.1) {
    throw new Error('Choose 0.01–5% and a reserve above zero up to 0.1 SOL.')
  }
  const bps = BigInt(Math.round(Number(percent) * 100))
  const cap = action.contribution ? action.contribution * bps / 10000n : 1_000_000n
  const maxInput = available < cap ? available : cap
  if (maxInput <= 0n) throw new Error('No USDC within the cap. Revise the limit or deposit SOL directly.')
  const minOutput = action.required - action.balance
  if (minOutput <= 0n) throw new Error('Wallet already funded.')
  const desired = action.cost + BigInt(target.slice(2).padEnd(9, '0')) - action.balance
  return { maxInput, minOutput, maxOutput: desired > minOutput ? desired : minOutput }
}

type Terms = ReturnType<typeof reserveLimits> & {
  wallet: PublicKey; source: PublicKey; mint: PublicKey; blockhash: string
}
type Quote = {
  inputMint: string; outputMint: string; destination: string; provider: string
  input: string; output: string; expiresAt: number; signature: string
}

// Accept only the counterparty's signature. No provider-supplied instructions
// enter the wallet. Both transfers settle atomically or neither does.
export function prepareSwap(terms: Terms, quote: Quote) {
  const { wallet, mint, source, blockhash, maxInput, minOutput, maxOutput } = terms
  if (quote.inputMint !== mint.toBase58() || quote.outputMint !== 'SOL' || quote.destination !== wallet.toBase58() ||
      typeof quote.input !== 'string' || typeof quote.output !== 'string' ||
      !/^[1-9]\d{0,19}$/.test(quote.input) || !/^[1-9]\d{0,19}$/.test(quote.output)) throw new Error('Invalid personal swap quote.')
  const input = BigInt(quote.input), output = BigInt(quote.output)
  if (input > maxInput || output < minOutput || output > maxOutput) throw new Error('Quote outside reserve limits. Revise the cap or deposit SOL directly.')
  const provider = new PublicKey(quote.provider)
  if (provider.equals(wallet) || !Number.isSafeInteger(quote.expiresAt) || quote.expiresAt <= Date.now()) throw new Error('Invalid payer or expired swap quote.')
  const data = Buffer.alloc(10)
  data[0] = 12 // SPL Token TransferChecked
  new DataView(data.buffer, data.byteOffset, data.length).setBigUint64(1, input, true)
  data[9] = 6
  const tx = new Transaction({ feePayer: provider, recentBlockhash: blockhash }).add(
    SystemProgram.transfer({ fromPubkey: provider, toPubkey: wallet, lamports: output }),
    new TransactionInstruction({ programId: TOKEN_PROGRAM, data, keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenAddress(provider, mint), isSigner: false, isWritable: true },
      { pubkey: wallet, isSigner: true, isWritable: false },
    ] }),
  )
  tx.addSignature(provider, Buffer.from(quote.signature, 'base64'))
  if (!tx.verifySignatures(false)) throw new Error('Invalid swap provider signature.')
  return { tx, input, output, expiresAt: quote.expiresAt }
}
