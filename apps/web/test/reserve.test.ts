import test from 'node:test'
import assert from 'node:assert/strict'
import { Keypair, Transaction, TransactionInstruction, type Connection } from '@solana/web3.js'
import { depositDiscriminator, joinPoolDiscriminator } from '../src/membership.ts'
import { estimateAction, formatSol, type Estimate } from '../src/reserve.ts'
import { reviewAction } from '../src/reserve-flow.ts'
import type { Review, ReviewChoice } from '../src/ReserveReview.tsx'
import { sha256 } from '../src/user-account.ts'

const wallet = Keypair.generate().publicKey
const source = Keypair.generate().publicKey
const mint = Keypair.generate().publicKey
const program = Keypair.generate().publicKey
const pool = Keypair.generate().publicKey
const vault = Keypair.generate().publicKey
const member = Keypair.generate().publicKey
const treasury = Keypair.generate().publicKey
const blockhash1 = Keypair.generate().publicKey.toBase58()
const blockhash2 = Keypair.generate().publicKey.toBase58()
const blockhash3 = Keypair.generate().publicKey.toBase58()

function joinTransaction(contribution = 10_000_001n, payer = wallet, blockhash = blockhash1) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash })
  const data = Buffer.alloc(80)
  data.set(joinPoolDiscriminator)
  data.writeBigUInt64LE(contribution, 8)
  tx.add(new TransactionInstruction({
    programId: program,
    data,
    keys: [payer, mint, pool, source, vault, member].map(pubkey => ({
      pubkey,
      isSigner: pubkey.equals(payer),
      isWritable: true,
    })),
  }))
  return tx
}

function depositTransaction(contribution = 2_500_000n, payer = wallet, blockhash = blockhash1) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash })
  const data = Buffer.alloc(16)
  data.set(depositDiscriminator)
  data.writeBigUInt64LE(contribution, 8)
  tx.add(new TransactionInstruction({
    programId: program,
    data,
    keys: [payer, mint, pool, member, source, vault].map(pubkey => ({
      pubkey,
      isSigner: pubkey.equals(payer),
      isWritable: true,
    })),
  }))
  return tx
}

async function createPoolTransaction(contribution = 25_000_000n, enrollment = 1_000_000n, payer = wallet) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash1 })
  const tag = Buffer.from((await sha256(Buffer.from('global:create_pool'))).slice(0, 8))
  const data = Buffer.alloc(64)
  tag.copy(data, 0)
  data.writeBigUInt64LE(contribution, 28)
  data.writeBigUInt64LE(enrollment, 36)
  tx.add(new TransactionInstruction({
    programId: program,
    data,
    keys: [payer, mint, source, treasury, pool, Keypair.generate().publicKey, vault, mint, member].map(pubkey => ({
      pubkey,
      isSigner: pubkey.equals(payer),
      isWritable: true,
    })),
  }))
  return tx
}

function mockRpc(options: {
  balance?: number
  fee?: number | null
  existingAccounts?: Array<{ data: Buffer; owner: typeof program; executable: boolean; lamports: number } | null>
  blockhash?: string
  lastValidBlockHeight?: number
} = {}) {
  const state = {
    balance: options.balance ?? 0,
    fee: options.fee === undefined ? 5000 : options.fee,
    existingAccounts: options.existingAccounts ?? [null],
    blockhash: options.blockhash ?? blockhash1,
    lastValidBlockHeight: options.lastValidBlockHeight ?? 1000,
    blockhashCalls: 0,
    balanceCalls: 0,
    feeCalls: 0,
    accountCalls: 0,
  }
  const rpc = {
    getMultipleAccountsInfo: async () => {
      state.accountCalls++
      return state.existingAccounts
    },
    getMinimumBalanceForRentExemption: async (size: number) => (128 + size) * 6960,
    getBalance: async () => {
      state.balanceCalls++
      return state.balance
    },
    getFeeForMessage: async () => {
      state.feeCalls++
      return { value: state.fee }
    },
    getLatestBlockhash: async () => {
      state.blockhashCalls++
      return { blockhash: state.blockhash, lastValidBlockHeight: state.lastValidBlockHeight }
    },
  } as unknown as Connection
  return { rpc, state }
}

function forbidFetch(t: test.TestContext) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (() => {
    throw new Error('Unexpected fetch/swap call during pool transaction review.')
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
}

test('estimateAction prices fees, account creation, required floor, and shortfall for zero, low, and sufficient SOL', async t => {
  forbidFetch(t)
  const tx = joinTransaction(10_000_001n)
  const { rpc, state } = mockRpc({ balance: 0, fee: 5000, existingAccounts: [null] })

  const zero: Estimate = await estimateAction(rpc, tx)
  assert.deepEqual(zero, {
    wallet,
    source,
    contribution: 10_000_001n,
    enrollment: 0n,
    fee: 5000n,
    rent: 5498400n,
    floor: 890880n,
    balance: 0n,
    cost: 5503400n,
    required: 6394280n,
    shortfall: 6394280n,
  })

  state.balance = 1_000_000
  const low = await estimateAction(rpc, tx)
  assert.equal(low.balance, 1_000_000n)
  assert.equal(low.shortfall, 5_394_280n)
  assert.equal(low.contribution, 10_000_001n)

  state.balance = 6_394_280
  const exact = await estimateAction(rpc, tx)
  assert.equal(exact.shortfall, 0n)

  state.balance = 10_000_000
  const sufficient = await estimateAction(rpc, tx)
  assert.equal(sufficient.shortfall, 0n)

  state.existingAccounts = [{ data: Buffer.alloc(662), owner: program, executable: false, lamports: 5498400 }]
  const existing = await estimateAction(rpc, tx)
  assert.equal(existing.rent, 0n)
  assert.equal(existing.cost, 5000n)
  assert.equal(existing.required, 895880n)

  const depositEst = await estimateAction(rpc, depositTransaction(2_500_000n))
  assert.equal(depositEst.rent, 0n)
  assert.equal(depositEst.contribution, 2_500_000n)
  assert.equal(depositEst.enrollment, 0n)
  assert.ok(depositEst.source?.equals(source))

  state.existingAccounts = [null, null, null, null]
  const createEst = await estimateAction(rpc, await createPoolTransaction(25_000_000n, 1_000_000n))
  assert.equal(createEst.contribution, 25_000_000n)
  assert.equal(createEst.enrollment, 1_000_000n)
  assert.equal(createEst.rent, BigInt((128 + 905 + 128 + 512 + 128 + 165 + 128 + 662) * 6960))
})

test('estimateAction and formatSol escalate on invalid inputs and malformed RPC estimates', async () => {
  const tx = joinTransaction()
  const { rpc, state } = mockRpc({ balance: 0 })

  await assert.rejects(estimateAction(null as unknown as Connection, tx), /Missing RPC connection/)
  await assert.rejects(estimateAction(rpc, new Transaction()), /Missing action or wallet/)

  const truncatedDataTx = new Transaction({ feePayer: wallet, recentBlockhash: blockhash1 }).add(new TransactionInstruction({
    programId: program,
    data: Buffer.from(joinPoolDiscriminator),
    keys: [wallet, mint, pool, source, vault, member].map(pubkey => ({ pubkey, isSigner: pubkey.equals(wallet), isWritable: true })),
  }))
  await assert.rejects(estimateAction(rpc, truncatedDataTx), /Malformed transaction instruction data/)

  const missingKeyTx = new Transaction({ feePayer: wallet, recentBlockhash: blockhash1 }).add(new TransactionInstruction({
    programId: program,
    data: Buffer.concat([Buffer.from(joinPoolDiscriminator), Buffer.alloc(72)]),
    keys: [{ pubkey: wallet, isSigner: true, isWritable: true }],
  }))
  await assert.rejects(estimateAction(rpc, missingKeyTx), /Malformed transaction instruction accounts/)

  const wrongPayerTx = joinTransaction(10_000_000n, Keypair.generate().publicKey)
  wrongPayerTx.feePayer = wallet
  await assert.rejects(estimateAction(rpc, wrongPayerTx), /Expected a single personal contribution/)

  state.existingAccounts = []
  await assert.rejects(estimateAction(rpc, tx), /Incomplete account rent estimate/)

  state.existingAccounts = [null]
  state.fee = null
  await assert.rejects(estimateAction(rpc, tx), /Invalid SOL estimate from RPC/)

  state.fee = 5000
  state.balance = -1
  await assert.rejects(estimateAction(rpc, tx), /Invalid SOL estimate from RPC/)

  state.balance = 0
  rpc.getMinimumBalanceForRentExemption = async () => 0
  await assert.rejects(estimateAction(rpc, tx), /Invalid SOL estimate from RPC/)

  assert.equal(formatSol(0n), '0.00 SOL')
  assert.equal(formatSol(5000n), '0.000005 SOL')
  assert.equal(formatSol(3993080n), '0.00399308 SOL')
  assert.equal(formatSol(1_500_000_000n), '1.50 SOL')
  assert.throws(() => formatSol(-1n), /Invalid SOL amount/)
  assert.throws(() => formatSol('100' as unknown as bigint), /Invalid SOL amount/)
})

test('reviewAction approves sufficient SOL without swap calls and preserves the full contribution', async t => {
  forbidFetch(t)
  const contribution = 10_000_001n
  const tx = joinTransaction(contribution)
  const originalData = Buffer.from(tx.instructions[0].data)
  const { rpc } = mockRpc({ balance: 10_000_000, fee: 5000, blockhash: blockhash1, lastValidBlockHeight: 1200 })
  const presented: Array<Review | null> = []

  const latest = await reviewAction(
    rpc,
    tx,
    'localnet',
    review => {
      presented.push(review)
      if (review && !review.checking) review.resolve('approve')
    },
    () => {},
  )

  assert.deepEqual(latest, { blockhash: blockhash1, lastValidBlockHeight: 1200 })
  assert.equal(tx.recentBlockhash, blockhash1)
  assert.deepEqual(tx.instructions[0].data, originalData)
  assert.equal(tx.instructions[0].data.readBigUInt64LE(8), contribution)
  assert.equal(presented.length, 2)
  assert.equal(presented[0]?.action.shortfall, 0n)
  assert.equal(presented[0]?.rechecked, false)
  assert.equal(presented[1], null)
})

test('reviewAction shows zero and low SOL shortfalls, supports cancellation, and blocks approval while short', async t => {
  forbidFetch(t)
  const tx = joinTransaction(10_000_001n)
  const { rpc, state } = mockRpc({ balance: 0 })
  const presented: Array<Review | null> = []

  await assert.rejects(
    reviewAction(
      rpc,
      tx,
      'localnet',
      review => {
        presented.push(review)
        if (review && !review.checking) review.resolve('cancel')
      },
      () => {},
    ),
    /Wallet review cancelled/,
  )
  assert.equal(presented[0]?.action.balance, 0n)
  assert.equal(presented[0]?.action.shortfall, 6_394_280n)
  assert.equal(presented.at(-1), null)

  state.balance = 1_000_000
  const lowPresented: Array<Review | null> = []
  await assert.rejects(
    reviewAction(
      rpc,
      tx,
      'localnet',
      review => {
        lowPresented.push(review)
        if (review && !review.checking) review.resolve('approve')
      },
      () => {},
    ),
    /Insufficient SOL for transaction fees and account creation/,
  )
  assert.equal(lowPresented[0]?.action.balance, 1_000_000n)
  assert.equal(lowPresented[0]?.action.shortfall, 5_394_280n)
  assert.equal(lowPresented.at(-1), null)
})

test('reviewAction rechecks after funding, refreshes blockhash/fees/state, requires fresh approval, and preserves contribution', async t => {
  forbidFetch(t)
  const contribution = 15_000_000n
  const tx = joinTransaction(contribution)
  const originalData = Buffer.from(tx.instructions[0].data)
  const { rpc, state } = mockRpc({ balance: 0, fee: 5000, blockhash: blockhash1, lastValidBlockHeight: 1001 })
  const snapshots: Array<{ balance: bigint; shortfall: bigint; fee: bigint; rechecked?: boolean; checking?: boolean }> = []
  let step = 0

  const latest = await reviewAction(
    rpc,
    tx,
    'localnet',
    review => {
      if (!review) return
      snapshots.push({
        balance: review.action.balance,
        shortfall: review.action.shortfall,
        fee: review.action.fee,
        rechecked: review.rechecked,
        checking: review.checking,
      })
      if (review.checking) return
      step++
      if (step === 1) {
        // Partial funding before first recheck (still low SOL, updated fee & blockhash)
        state.balance = 1_500_000
        state.fee = 6000
        state.blockhash = blockhash2
        state.lastValidBlockHeight = 1002
        review.resolve('recheck')
      } else if (step === 2) {
        // Full funding before second recheck
        state.balance = 7_000_000
        state.fee = 7000
        state.blockhash = blockhash3
        state.lastValidBlockHeight = 1003
        review.resolve('recheck')
      } else {
        review.resolve('approve')
      }
    },
    () => {},
  )

  assert.equal(step, 3)
  assert.equal(state.blockhashCalls, 3)
  assert.equal(state.balanceCalls, 3)
  assert.equal(state.feeCalls, 3)
  assert.equal(state.accountCalls, 3)
  assert.deepEqual(latest, { blockhash: blockhash3, lastValidBlockHeight: 1003 })
  assert.equal(tx.recentBlockhash, blockhash3)
  assert.deepEqual(tx.instructions[0].data, originalData)
  assert.equal(tx.instructions[0].data.readBigUInt64LE(8), contribution)
  assert.deepEqual(
    snapshots.filter(item => !item.checking),
    [
      { balance: 0n, shortfall: 6_394_280n, fee: 5000n, rechecked: false, checking: false },
      { balance: 1_500_000n, shortfall: 4_895_280n, fee: 6000n, rechecked: true, checking: false },
      { balance: 7_000_000n, shortfall: 0n, fee: 7000n, rechecked: true, checking: false },
    ],
  )
})

test('reviewAction rejects wallet or network changes during review and recheck and always clears the dialog', async t => {
  forbidFetch(t)
  const tx = joinTransaction()
  const { rpc } = mockRpc({ balance: 0 })
  let active = true
  let lastPresented: Review | null | undefined

  await assert.rejects(
    reviewAction(
      rpc,
      tx,
      'localnet',
      review => {
        lastPresented = review
        if (review && !review.checking) {
          active = false
          review.resolve('cancel')
        }
      },
      () => {
        if (!active) throw new Error('Wallet or network changed during transaction approval. Retry on the selected network.')
      },
    ),
    /Wallet or network changed during transaction approval/,
  )
  assert.equal(lastPresented, null)

  // Wallet changes mid-recheck (feePayer mutated)
  const otherWallet = Keypair.generate().publicKey
  let recheckTriggered = false
  await assert.rejects(
    reviewAction(
      rpc,
      tx,
      'localnet',
      review => {
        lastPresented = review
        if (review && !review.checking && !recheckTriggered) {
          recheckTriggered = true
          tx.feePayer = otherWallet
          review.resolve('recheck')
        }
      },
      () => {},
    ),
    /Wallet changed during transaction approval/,
  )
  assert.equal(lastPresented, null)

  // Cancel while recheck RPC is in flight
  const freshTx = joinTransaction()
  let checkingReview: Review | undefined
  let rechecking = false
  const slowRpc = {
    ...rpc,
    getLatestBlockhash: async () => {
      if (rechecking) {
        assert.ok(checkingReview?.checking)
        checkingReview.resolve('cancel')
      }
      return { blockhash: blockhash1, lastValidBlockHeight: 1000 }
    },
  } as unknown as Connection
  await assert.rejects(
    reviewAction(
      slowRpc,
      freshTx,
      'localnet',
      review => {
        lastPresented = review
        if (review && !review.checking) {
          rechecking = true
          review.resolve('recheck')
        } else if (review?.checking) {
          checkingReview = review
        }
      },
      () => {},
    ),
    /Wallet review cancelled/,
  )
  assert.equal(lastPresented, null)
})

test('reviewAction escalates on invalid parameters, invalid RPC blockhash, and unknown review actions', async () => {
  const tx = joinTransaction()
  const { rpc, state } = mockRpc({ balance: 10_000_000 })

  await assert.rejects(reviewAction(null as unknown as Connection, tx, 'localnet', () => {}, () => {}), /Missing RPC connection for review/)
  await assert.rejects(reviewAction(rpc, new Transaction(), 'localnet', () => {}, () => {}), /Missing wallet for review/)
  await assert.rejects(reviewAction(rpc, tx, '   ', () => {}, () => {}), /Missing network for review/)
  await assert.rejects(reviewAction(rpc, tx, 'localnet', null as unknown as (r: Review | null) => void, () => {}), /Missing review presenter/)
  await assert.rejects(reviewAction(rpc, tx, 'localnet', () => {}, null as unknown as () => void), /Missing wallet session guard/)

  state.blockhash = ''
  state.lastValidBlockHeight = 0
  await assert.rejects(reviewAction(rpc, tx, 'localnet', () => {}, () => {}), /Invalid blockhash from RPC/)

  state.blockhash = blockhash1
  state.lastValidBlockHeight = 1000
  await assert.rejects(
    reviewAction(
      rpc,
      tx,
      'localnet',
      review => {
        if (review && !review.checking) review.resolve('swap' as unknown as ReviewChoice)
      },
      () => {},
    ),
    /Invalid wallet review action/,
  )
})

test('profile linking budgets rent for one wallet link and rejects a missing account', async () => {
  const { rpc } = mockRpc()
  const tx = new Transaction({ feePayer: wallet, recentBlockhash: blockhash1 })
  tx.add(new TransactionInstruction({
    programId: program,
    keys: Array.from({ length: 7 }, (_, i) => ({ pubkey: i === 0 ? wallet : Keypair.generate().publicKey, isSigner: i < 3, isWritable: true })),
    data: Buffer.from((await sha256(Buffer.from('global:link_wallet'))).slice(0, 8)),
  }))
  const estimate = await estimateAction(rpc, tx)
  assert.equal(estimate.rent, BigInt((128 + 74) * 6960))
  assert.equal(estimate.contribution, 0n)
  tx.instructions[0].keys.pop()
  await assert.rejects(() => estimateAction(rpc, tx), { message: 'Malformed transaction instruction accounts.' })
})

test('approval cannot authorize a changed contribution', async () => {
  const tx = joinTransaction()
  const { rpc } = mockRpc({ balance: 10_000_000 })
  await assert.rejects(reviewAction(rpc, tx, 'localnet', review => {
    if (!review) return
    tx.instructions[0].data[8] ^= 1
    review.resolve('approve')
  }, () => {}), { message: 'Transaction changed during wallet review.' })
})
