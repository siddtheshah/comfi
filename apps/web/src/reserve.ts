import { Buffer } from 'buffer'
import { PublicKey, Transaction, type Connection } from '@solana/web3.js'
import { sha256 } from './user-account.ts'

// Account index and allocated bytes (including discriminator) from the Anchor
// SPACE constants. Simulation alone cannot price creation for an unfunded payer.
const allocations: Record<string, [number, number][]> = {
  create_user: [[2, 102], [3, 74], [4, 107]],
  link_wallet: [[6, 74]],
  create_pool: [[4, 905], [5, 512], [6, 165], [8, 662]],
  join_pool: [[5, 662]], deposit: [],
  execute_admit_member: [[5, 662]],
  create_proposal_with_terms: [[3, 359]], open_closure_ballot: [[4, 256]], vote_closure: [[5, 128]], revise_closure: [],
  create_proposal: [[3, 359]], vote: [[4, 74]],
  execute_spender_limit: [[4, 97]], execute_automation_spender_limit: [[6, 97]],
  create_deployer: [[1, 487]], deploy_automation: [[3, 716]],
  publish_automation_deployer: [[5, 464]], prepare_automation_installation: [[7, 413]],
  stage_automation_spec: [[2, 1399]],
}
const tags = Promise.all(Object.keys(allocations).map(async name => ({
  name, tag: Buffer.from((await sha256(Buffer.from('global:' + name))).slice(0, 8)),
})))

function atomic(value: number | null, minimum = 0) {
  if (value === null || !Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid SOL estimate from RPC.')
  return BigInt(value)
}

export async function estimateAction(connection: Connection, tx: Transaction) {
  if (!connection) throw new Error('Missing RPC connection.')
  if (!tx?.feePayer || !tx.instructions.length) throw new Error('Missing action or wallet.')
  const wallet = tx.feePayer
  let source: PublicKey | undefined
  let contribution = 0n, enrollment = 0n
  const accounts = new Map<string, number>()
  const knownTags = await tags
  for (const ix of tx.instructions) {
    const name = knownTags.find(({ tag }) => ix.data.length >= 8 && tag.equals(Buffer.from(ix.data.subarray(0, 8))))?.name
    if (!name) continue
    for (const [index, size] of allocations[name]) {
      if (!ix.keys[index]) throw new Error('Malformed transaction instruction accounts.')
      accounts.set(ix.keys[index].pubkey.toBase58(), size)
    }
    const amount = (offset: number) => {
      if (ix.data.length < offset + 8) throw new Error('Malformed transaction instruction data.')
      return new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.length).getBigUint64(offset, true)
    }
    if (['join_pool', 'deposit', 'create_pool'].includes(name)) {
      const sourceIndex = name === 'create_pool' ? 2 : name === 'join_pool' ? 3 : 4
      if (!ix.keys[0] || !ix.keys[sourceIndex]) throw new Error('Malformed transaction instruction accounts.')
      if (source || !ix.keys[0].pubkey.equals(wallet)) throw new Error('Expected a single personal contribution.')
      source = ix.keys[sourceIndex].pubkey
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
  const cost = fee + rent
  const required = cost + floor
  const shortfall = required > balance ? required - balance : 0n
  return { wallet, source, contribution, enrollment, fee, rent, floor, balance, cost, required, shortfall }
}
export type Estimate = Awaited<ReturnType<typeof estimateAction>>

export function formatSol(amount: bigint): string {
  if (typeof amount !== 'bigint' || amount < 0n) throw new Error('Invalid SOL amount.')
  return (amount / 1_000_000_000n).toString() + '.' + (amount % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '').padEnd(2, '0') + ' SOL'
}
