import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { Keypair, PublicKey, SystemProgram, type Connection, type ParsedTransactionWithMeta, type PartiallyDecodedInstruction } from '@solana/web3.js'
import { decodeVotingMember, type GovernanceSnapshot } from '../src/governance.ts'
import { buildMembershipFundingTransaction as build, formatFundingAmount } from '../src/membership.ts'
import { fetchDepositHistory } from '../src/deposit-history.ts'
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAM, tokenAddress } from '../src/pool-setup.ts'
import { decodePoolAccountData, toBase58 } from '../src/solana.ts'
import { creator, poolAddress, poolBytes } from './fixtures/pool.ts'
import { memberAddress, memberBytes, programId, writer } from './fixtures/governance.ts'

const program = new PublicKey(programId)
const poolKey = new PublicKey(poolAddress)
const wallet = new PublicKey(creator)
const mint = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey
const alternate = Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey
const ata = tokenAddress(wallet, mint)
const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
const tag = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)
function snapshot({ open = true, member = true, locked = false, closing = false, cursor = false } = {}): GovernanceSnapshot {
  const pool = decodePoolAccountData(poolAddress, poolBytes({ open, locked, closing, cursor }))
  return {
    pool: { ...pool, balanceUsdc: '$100.00', vaultBalanceAtomic: 100_000_000n },
    now: pool.cycleStartedAt,
    members: member ? [decodeVotingMember(memberAddress, memberBytes(), 9n)] : [],
    withdrawals: [],
    receipts: [],
    proposals: [],
  }
}

function fixture(balance = 40_000_000n) {
  const w = writer('GlobalConfig')
  w.key(creator)
  w.key(mint.toBase58())
  w.zeros(42)
  const mintData = Buffer.alloc(82)
  mintData[44] = 6
  mintData[45] = 1
  const tokenData = Buffer.alloc(165)
  mint.toBuffer().copy(tokenData)
  wallet.toBuffer().copy(tokenData, 32)
  tokenData.writeBigUInt64LE(balance, 64)
  tokenData[108] = 1
  return {
    async getAccountInfo(address: PublicKey, commitment: string) {
      assert.equal(commitment, 'confirmed')
      if (address.equals(global)) return { data: w.result(), owner: program }
      assert.ok(address.equals(mint))
      return { data: mintData, owner: TOKEN_PROGRAM }
    },
    async getTokenAccountsByOwner(owner: PublicKey, filter: { mint: PublicKey }, commitment: string) {
      assert.ok(owner.equals(wallet))
      assert.ok(filter.mint.equals(mint))
      assert.equal(commitment, 'confirmed')
      return { value: [alternate, ata].map(pubkey => ({ pubkey, account: { data: tokenData, owner: TOKEN_PROGRAM } })) }
    },
  } as unknown as Connection
}

test('deposit encodes exact USDC, selects the associated token account, and obeys the signed account layout', async () => {
  const s = snapshot({ locked: true })
  const transaction = await build(fixture(), programId, creator, s, 'deposit', '1.000001')
  const [ix] = transaction.instructions
  assert.ok(ix.programId.equals(program))
  assert.deepEqual(ix.keys.map(key => [key.pubkey.toBase58(), key.isSigner, key.isWritable]), [
    [creator, true, true], [global.toBase58(), false, false], [poolAddress, false, true], [memberAddress, false, true],
    [ata.toBase58(), false, true], [s.pool.vault, false, true], [TOKEN_PROGRAM.toBase58(), false, false],
  ])
  assert.equal(ix.data.length, 16)
  assert.deepEqual(ix.data.subarray(0, 8), tag('deposit'))
  assert.equal(ix.data.readBigUInt64LE(8), 1_000_001n)
})

test('direct join encodes the initial deposit and uses a non-associated funded token account when needed', async () => {
  const s = snapshot({ member: false })
  const connection = fixture()
  const getAccounts = connection.getTokenAccountsByOwner
  connection.getTokenAccountsByOwner = async (...args) => {
    const result = await getAccounts(...args)
    result.value.pop()
    return result
  }
  const [ix] = (await build(connection, programId, creator, s, 'join', '10')).instructions
  assert.deepEqual(ix.keys.map(key => [key.pubkey.toBase58(), key.isSigner, key.isWritable]), [
    [creator, true, true], [global.toBase58(), false, false], [poolAddress, false, true], [alternate.toBase58(), false, true],
    [s.pool.vault, false, true], [memberAddress, false, true], [TOKEN_PROGRAM.toBase58(), false, false],
    [SystemProgram.programId.toBase58(), false, false],
  ])
  assert.equal(ix.data.length, 80)
  assert.deepEqual(ix.data.subarray(0, 8), tag('join_pool'))
  assert.equal(ix.data.readBigUInt64LE(8), 10_000_000n)
  assert.deepEqual(ix.data.subarray(16), Buffer.alloc(64))
})

test('deposit rejects invalid amounts, nonmembers, inactive accounts, and insufficient deployment USDC', async () => {
  const missing = fixture()
  missing.getTokenAccountsByOwner = async () => ({ context: { slot: 1 }, value: [] })
  await assert.rejects(build(missing, programId, creator, snapshot({ member: false }), 'join', '10'), {
    message: 'USDC shortfall: 10.00 USDC. Fund one account on this network with the full 10.00 USDC. This wallet has no usable USDC account on this network.',
  })
  const connection = fixture(1_000_000n)
  await assert.rejects(build(connection, programId, creator, snapshot(), 'unknown' as never, '1'), { message: 'Invalid membership funding action.' })
  await assert.rejects(build(connection, programId, creator, snapshot(), 'deposit', '1e1'), { message: 'Enter a USDC amount with up to six decimal places.' })
  await assert.rejects(build(connection, programId, creator, snapshot(), 'deposit', '0'), { message: 'Enter an amount greater than zero.' })
  await assert.rejects(build(connection, programId, creator, snapshot(), 'deposit', '23.000001'), { message: 'You can deposit up to 23.00 USDC before reaching the surplus cap.' })
  await assert.rejects(build(connection, programId, creator, snapshot({ member: false }), 'deposit', '1'), { message: 'An active pool membership is required to deposit.' })
  const inactive = snapshot()
  inactive.members[0].status = 'Evicted'
  await assert.rejects(build(connection, programId, creator, inactive, 'deposit', '1'), { message: 'An active pool membership is required to deposit.' })
  await assert.rejects(build(connection, programId, creator, snapshot(), 'deposit', '2'), { message: `USDC shortfall: 1.00 USDC. Fund one account on this network with the full 2.00 USDC. Account ${alternate.toBase58()} has 1.00 USDC available.` })
  await assert.rejects(build(connection, programId, creator, snapshot({ closing: true }), 'deposit', '1'), { message: 'This pool is closing.' })
  const overdue = snapshot({ cursor: true })
  overdue.pool.testingEnabled = false
  await assert.rejects(build(connection, programId, creator, overdue, 'deposit', '1'), { message: 'Finish cycle rollover before funding the pool.' })
})

test('deposit capacity consumes stale surplus only for unpaused members at the next cycle', async () => {
  const s = snapshot()
  const member = s.members[0]
  assert.equal(member.surplusCycle, 9n)
  s.pool.currentCycle += 1n
  member.surplusAmount = 30_000_000n
  const [instruction] = (await build(fixture(), programId, creator, s, 'deposit', '20')).instructions
  assert.equal(instruction.data.readBigUInt64LE(8), 20_000_000n)
  await assert.rejects(build(fixture(), programId, creator, s, 'deposit', '20.000001'), {
    message: 'You can deposit up to 20.00 USDC before reaching the surplus cap.',
  })
  member.isPaused = true
  await assert.rejects(build(fixture(), programId, creator, s, 'deposit', '1'), {
    message: 'You can deposit up to 0.00 USDC before reaching the surplus cap.',
  })
})

test('deposit capacity includes a sole legacy founder reserve after subtracting escrow', async () => {
  const s = snapshot()
  s.pool.memberCount = 1
  s.pool.metrics!.headMember = memberAddress
  s.pool.metrics!.totalNonConferredCapital = 26_000_000n
  s.pool.metrics!.totalEscrowedSurplus = 4_000_000n
  s.members[0].surplusAmount = 0n
  await assert.rejects(build(fixture(), programId, creator, s, 'deposit', '3.000001'), {
    message: 'You can deposit up to 3.00 USDC before reaching the surplus cap.',
  })
  const [instruction] = (await build(fixture(), programId, creator, s, 'deposit', '3')).instructions
  assert.equal(instruction.data.readBigUInt64LE(8), 3_000_000n)
  s.pool.metrics!.headMember = creator
  await build(fixture(), programId, creator, s, 'deposit', '4')
})

test('direct join validates admission mode, capacity, lock state, amount, and duplicate member PDAs', async () => {
  const connection = fixture()
  const full = snapshot({ member: false })
  full.pool.memberCount = full.pool.memberCap
  await assert.rejects(build(connection, programId, creator, full, 'join', '10'), { message: 'This pool has reached its member capacity.' })
  await assert.rejects(build(connection, programId, creator, snapshot({ open: false, member: false }), 'join', '10'), { message: 'This pool requires a vouched invitation.' })
  await assert.rejects(build(connection, programId, creator, snapshot({ locked: true, member: false }), 'join', '10'), { message: 'This pool is locked.' })
  await assert.rejects(build(connection, programId, creator, snapshot(), 'join', '10'), { message: 'This wallet already has a membership record in this pool.' })
  await assert.rejects(build(connection, programId, creator, snapshot({ member: false }), 'join', '9.999999'), { message: 'The initial deposit is below the pool minimum.' })
  await assert.rejects(build(connection, programId, creator, snapshot({ member: false }), 'join', '50.000001'), { message: 'The initial deposit cannot exceed twice the cycle contribution.' })
  const free = snapshot({ member: false })
  free.pool.minimumDepositAtomic = 0n
  assert.equal((await build(connection, programId, creator, free, 'join', '0')).instructions[0].data.readBigUInt64LE(8), 0n)
  assert.equal(formatFundingAmount(12_345_678n), '12.345678 USDC')
  assert.equal(formatFundingAmount(1n), '0.000001 USDC')
  assert.throws(() => formatFundingAmount(-1n), { message: 'Invalid deposit amount.' })
})

function instruction(name: string, accounts: PublicKey[], amount: bigint, length = 16, offset = 8): PartiallyDecodedInstruction {
  const data = Buffer.alloc(length)
  tag(name).copy(data)
  data.writeBigUInt64LE(amount, offset)
  return { programId: program, accounts, data: toBase58(data) }
}

function confirmedTransaction(signature: string, instructions: PartiallyDecodedInstruction[], inner: PartiallyDecodedInstruction[] = []): ParsedTransactionWithMeta {
  return {
    transaction: { signatures: [signature], message: { instructions, accountKeys: [], recentBlockhash: creator } },
    meta: { err: null, fee: 0, preBalances: [], postBalances: [], innerInstructions: [{ index: 0, instructions: inner }] },
    slot: 1,
    blockTime: 1001,
  }
}

test('deposit history paginates confirmed pool transactions, finds direct and inner deposits, and ignores failures', async () => {
  const member = new PublicKey(memberAddress)
  const vault = new PublicKey(snapshot().pool.vault)
  const deposit = instruction('deposit', [wallet, global, poolKey, member, ata, vault], 1n, 20)
  const join = instruction('join_pool', [wallet, global, poolKey, ata, vault, member], 10_000_000n, 80)
  const sponsored = instruction('sponsored_join_pool', [wallet, global, poolKey, ata, vault, member], 2_000_000n, 80)
  const founder = instruction('create_pool', [wallet, global, ata, alternate, poolKey, global, vault, mint, member], 11_000_000n, 165, 28)
  const wrongPool = instruction('deposit', [wallet, global, mint, member, ata, vault], 12n)
  const wrongProgram = { ...deposit, programId: SystemProgram.programId }
  const rows = Array.from({ length: 20 }, (_, i) => ({
    signature: `signature${i}`, slot: 100 + i, memo: null, err: i === 19 ? { InstructionError: [0, 'InvalidArgument'] } : null,
  }))
  const tx = confirmedTransaction(rows[0].signature, [wrongProgram, founder, wrongPool], [deposit, join, sponsored])
  const failed = confirmedTransaction(rows[1].signature, [deposit])
  failed.meta!.err = { InstructionError: [0, 'InvalidArgument'] }
  const result = await fetchDepositHistory({
    async getSignaturesForAddress(address, options, commitment) {
      assert.ok(address.equals(poolKey))
      assert.deepEqual(options, { limit: 20, before: 'previous' })
      assert.equal(commitment, 'confirmed')
      return rows
    },
    async getParsedTransactions(signatures, options) {
      assert.deepEqual(signatures, rows.slice(0, -1).map(row => row.signature))
      assert.deepEqual(options, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
      return [tx, failed, ...signatures.slice(2).map(() => null)]
    },
  }, programId, poolAddress, vault.toBase58(), 'previous')
  assert.deepEqual(result.events.map(({ kind, amount, wallet, member, signature, blockTime }) => [kind, amount, wallet, member, signature, blockTime]), [
    ['Deposit', 1n, creator, memberAddress, rows[0].signature, 1001],
    ['Joined with deposit', 10_000_000n, creator, memberAddress, rows[0].signature, 1001],
    ['Joined with deposit', 2_000_000n, creator, memberAddress, rows[0].signature, 1001],
    ['Pool creation deposit', 11_000_000n, creator, memberAddress, rows[0].signature, 1001],
  ])
  assert.equal(new Set(result.events.map(event => event.id)).size, 4)
  assert.equal(result.unavailable, 17)
  assert.equal(result.before, rows.at(-1)?.signature)
})

test('historical sponsored joins record only the initial deposit, even with a reward transfer', async () => {
  const vault = new PublicKey(snapshot().pool.vault)
  const [receipt] = PublicKey.findProgramAddressSync([Buffer.from('sponsored_enrollment'), wallet.toBuffer()], program)
  const [budget] = PublicKey.findProgramAddressSync([Buffer.from('enrollment'), poolKey.toBuffer()], program)
  const rewardVault = tokenAddress(budget, mint)
  const accounts = [
    wallet, global, poolKey, ata, vault, new PublicKey(memberAddress), receipt, budget, rewardVault,
    mint, TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SystemProgram.programId, program, program,
  ]
  const legacy = instruction('sponsored_join_pool', accounts, 12_345_678n, 80)
  const reward = {
    programId: TOKEN_PROGRAM, accounts: [rewardVault, ata, budget],
    data: toBase58(Buffer.from([3, 64, 66, 15, 0, 0, 0, 0, 0])),
  }
  const transactions = [
    confirmedTransaction('paid', [legacy], [reward]),
    confirmedTransaction('free', [instruction('sponsored_join_pool', accounts, 0n, 80)], [reward]),
    confirmedTransaction('failed', [legacy]),
  ]
  transactions[2].meta!.err = { InstructionError: [0, 'InvalidArgument'] }
  const rpc = {
    async getSignaturesForAddress() {
      return transactions.map(tx => ({ signature: tx.transaction.signatures[0], slot: 1, memo: null, err: null }))
    },
    async getParsedTransactions() { return transactions },
  }
  const history = () => fetchDepositHistory(rpc, programId, poolAddress, vault.toBase58())
  assert.deepEqual((await history()).events, [{
    id: 'paid:0:0', signature: 'paid', wallet: creator, member: memberAddress,
    amount: 12_345_678n, kind: 'Joined with deposit', blockTime: 1001,
  }])
  accounts[5] = alternate
  await assert.rejects(history(), { message: 'Deposit history transaction has an invalid member account.' })
})

test('deposit history rejects an incomplete response or a transaction with a mismatched signature', async () => {
  const s = snapshot()
  const rpc = {
    async getSignaturesForAddress() { return [{ signature: 'expected', slot: 1, memo: null, err: null }] },
    async getParsedTransactions(): Promise<(ParsedTransactionWithMeta | null)[]> { return [] },
  }
  await assert.rejects(fetchDepositHistory(rpc, programId, poolAddress, s.pool.vault), { message: 'Incomplete deposit history response.' })
  rpc.getParsedTransactions = async () => [confirmedTransaction('wrong', [])]
  await assert.rejects(fetchDepositHistory(rpc, programId, poolAddress, s.pool.vault), { message: 'Deposit history transaction did not match its signature.' })
})
