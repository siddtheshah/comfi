import test from 'node:test'
import assert from 'node:assert/strict'
import { Keypair, Transaction, TransactionInstruction, type Connection } from '@solana/web3.js'
import { joinPoolDiscriminator } from '../src/membership.ts'
import { estimateAction, personalFunds, prepareSwap, reserveLimits, type Estimate } from '../src/reserve.ts'
import { reviewAction } from '../src/reserve-flow.ts'

const wallet = Keypair.generate().publicKey
const source = Keypair.generate().publicKey
const mint = Keypair.generate().publicKey
const provider = Keypair.generate().publicKey
const action: Estimate = { wallet, source, balance: 0n, contribution: 10_000_001n, enrollment: 0n,
  fee: 5000n, rent: 3097200n, transfer: 0n, cost: 3102200n, required: 3993080n }

test('join prices only missing accounts and rejects incomplete or unpriced actions', async () => {
  const tx = new Transaction({ feePayer: wallet, recentBlockhash: mint.toBase58() })
  const data = Buffer.alloc(80)
  data.set(joinPoolDiscriminator)
  data.writeBigUInt64LE(action.contribution, 8)
  tx.add(new TransactionInstruction({ programId: provider, data,
    keys: [wallet, mint, provider, source, mint, provider].map(pubkey => ({ pubkey, isSigner: pubkey === wallet, isWritable: true })) }))
  const rpc = {
    getMultipleAccountsInfo: async () => [null],
    getMinimumBalanceForRentExemption: async (size: number) => (128 + size) * 6960,
    getBalance: async () => 0, getFeeForMessage: async () => ({ value: 5000 }),
  } as unknown as Connection
  assert.deepEqual(await estimateAction(rpc, tx), action)
  rpc.getMultipleAccountsInfo = async () => [{ data: Buffer.alloc(317), owner: provider, executable: false, lamports: 3097200 }]
  assert.equal((await estimateAction(rpc, tx)).rent, 0n)
  rpc.getMultipleAccountsInfo = async () => []
  await assert.rejects(estimateAction(rpc, tx), /Incomplete account rent estimate/)
  rpc.getMultipleAccountsInfo = async () => [null]
  rpc.getMinimumBalanceForRentExemption = async () => 0
  await assert.rejects(estimateAction(rpc, tx), /Invalid SOL estimate from RPC/)
  await assert.rejects(reviewAction(rpc, new Transaction(), '', '', assert.fail, assert.fail, assert.fail), /Missing wallet for review/)
  rpc.getAccountInfo = async () => null
  await assert.rejects(personalFunds(rpc, provider.toBase58(), action), /ComFi USDC is not configured/)
})

test('cap rounds down and never borrows from the contribution or exceeds reserve need', () => {
  assert.deepEqual(reserveLimits(action, 400000n, '2', '0.002'),
    { maxInput: 200000n, minOutput: 3993080n, maxOutput: 5102200n })
  assert.equal(reserveLimits(action, 123n, '2', '0.002').maxInput, 123n)
  assert.equal(reserveLimits({ ...action, contribution: 0n }, 9000000n, '2', '0.002').maxInput, 1000000n)
  assert.throws(() => reserveLimits(action, 0n, '2', '0.002'), /No USDC within the cap/)
  assert.throws(() => reserveLimits(action, 500n, '6', '0.002'), /Choose 0.01–5%/)
  assert.throws(() => reserveLimits(action, 500n, '2', '-1'), /Choose 0.01–5%/)
  assert.throws(() => reserveLimits({ ...action, balance: action.required }, 500n, '2', '0.002'), /Wallet already funded/)
})

test('untrusted quote cannot change payment, mint, recipient, time or amount', () => {
  const terms = { wallet, source, mint, blockhash: provider.toBase58(), maxInput: 10n, minOutput: 2n, maxOutput: 20n }
  const quote = { inputMint: mint.toBase58(), outputMint: 'SOL', destination: wallet.toBase58(),
    provider: provider.toBase58(), input: '10', output: '12', signature: Buffer.alloc(64).toString('base64'), expiresAt: Date.now() + 60000 }
  for (const patch of [{ inputMint: source.toBase58() }, { outputMint: 'WSOL' }, { destination: provider.toBase58() }, { input: '0' }]) {
    assert.throws(() => prepareSwap(terms, { ...quote, ...patch }), /Invalid personal swap quote/)
  }
  for (const patch of [{ input: '11' }, { output: '1' }, { output: '21' }]) {
    assert.throws(() => prepareSwap(terms, { ...quote, ...patch }), /Quote outside reserve limits/)
  }
  assert.throws(() => prepareSwap(terms, { ...quote, expiresAt: 0 }), /expired swap quote/)
  assert.throws(() => prepareSwap(terms, quote), /Invalid swap provider signature/)
})
