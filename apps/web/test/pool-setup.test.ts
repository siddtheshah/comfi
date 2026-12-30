import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, type SignatureStatus, type TransactionResponse } from '@solana/web3.js'
import { checkPoolSetup, defaultPoolSetup, linkedUserAccounts, loadPoolSetup, poolSetupTransaction, requireWalletLink, savePoolSetup, tokenAddress, TOKEN_PROGRAM, usdcAmount, validatePoolSetup, walletMemberships } from '../src/pool-setup.ts'
import { decodePoolAccountData, toBase58 } from '../src/solana.ts'
import { decodeVotingMember } from '../src/governance.ts'
import { USER_ACCOUNT_PROGRAM } from '../src/user-account.ts'
import { memberBytes } from './fixtures/governance.ts'
import { creator, poolAddress, poolBytes } from './fixtures/pool.ts'
const tag = (name: string) => createHash('sha256').update(name).digest().subarray(0, 8)
const program = new PublicKey('3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP')
function fixture() {
  const signer = Keypair.generate(), wallet = signer.publicKey, userId = Buffer.alloc(32, 3)
  const user = PublicKey.findProgramAddressSync([Buffer.from('user'), userId], USER_ACCOUNT_PROGRAM)[0]
  const linkAddress = PublicKey.findProgramAddressSync([Buffer.from('wallet'), user.toBuffer(), wallet.toBuffer()], USER_ACCOUNT_PROGRAM)[0]
  const userData = Buffer.alloc(102); tag('account:UserAccount').copy(userData); userData[8] = 1; userId.copy(userData, 9)
  const linkData = Buffer.concat([tag('account:WalletLink'), user.toBuffer(), wallet.toBuffer(), Buffer.from([1, 255])])
  const account = { owner: USER_ACCOUNT_PROGRAM, data: userData }, link = { owner: USER_ACCOUNT_PROGRAM, data: linkData }
  const config = { owner: program, data: Buffer.alloc(114) }; tag('account:GlobalConfig').copy(config.data)
  const mint = Keypair.generate().publicKey; mint.toBuffer().copy(config.data, 40); Keypair.generate().publicKey.toBuffer().copy(config.data, 72)
  const token = { owner: TOKEN_PROGRAM, data: Buffer.alloc(165) }; mint.toBuffer().copy(token.data); wallet.toBuffer().copy(token.data, 32); token.data.writeBigUInt64LE(50_000_000n, 64); token.data[108] = 1
  const connection = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys[0].equals(program) ? [{ executable: true }, config] : [account, link],
    getAccountInfo: async () => token,
    getProgramAccounts: async () => [{ pubkey: linkAddress, account: link }],
  } as unknown as Connection
  return { signer, wallet, user, linkAddress, account, link, config, token, mint, connection }
}

async function recoveryFixture() {
  const f = fixture()
  const { transaction, ...receipt } = await poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup)
  transaction.feePayer = f.wallet
  transaction.recentBlockhash = Keypair.generate().publicKey.toBase58()
  transaction.sign(f.signer)
  const signature = toBase58(transaction.signature!)
  const status: SignatureStatus = { slot: 1, confirmations: 1, confirmationStatus: 'confirmed', err: null }
  const response: TransactionResponse = {
    slot: 1,
    transaction: { message: transaction.compileMessage(), signatures: [signature] },
    meta: { err: null, fee: 5000, preBalances: [], postBalances: [] },
  }
  f.connection.getSignatureStatuses = async (signatures, config) => {
    assert.deepEqual(signatures, [signature])
    assert.equal(config?.searchTransactionHistory, true)
    return { context: { slot: 1 }, value: [status] }
  }
  f.connection.getTransaction = async (requestedSignature, config) => {
    assert.equal(requestedSignature, signature)
    assert.equal(config?.commitment, 'confirmed')
    return response
  }
  return { ...f, receipt, transaction, signature, status, response }
}
test('pool amounts preserve atomic precision and reject invalid settings', () => {
  assert.equal(usdcAmount('9007199254.740993'), 9_007_199_254_740_993n)
  for (const value of ['', 'NaN', '-1', '1e2', '1.0000001', '18446744073709.551616']) assert.throws(() => usdcAmount(value), /USDC/)
  for (const params of [{ minimumDeposit: '0' }, { obligation: '0' }, { initialDeposit: '9' }, { initialDeposit: '21' }, { memberCap: 2.5 }, { memberCap: 501 }, { cycleDays: Infinity }, { cycleDays: 0 }, { voteThreshold: 5000 }, { voteThreshold: NaN }]) assert.throws(() => validatePoolSetup({ ...defaultPoolSetup, ...params }), /Deposit|capacity|duration|threshold/)
})
test('account discovery checks live canonical user and wallet links', async () => {
  const f = fixture()
  assert.deepEqual(await linkedUserAccounts(f.connection, f.wallet), [f.user.toBase58()])
  f.link.data[72] = 0
  assert.deepEqual(await linkedUserAccounts(f.connection, f.wallet), [])
  await assert.rejects(() => requireWalletLink(f.connection, f.user, f.wallet), /no active link/)
  f.link.data[72] = 1; f.link.data[40] ^= 1
  await assert.rejects(() => requireWalletLink(f.connection, f.user, f.wallet), /no active link/)
  f.link.data[40] ^= 1; f.account.data[9] ^= 1
  await assert.rejects(() => requireWalletLink(f.connection, f.user, f.wallet), /Invalid UserAccount/)
  f.account.owner = program
  await assert.rejects(() => linkedUserAccounts(f.connection, f.wallet), /invalid owner/)
})
test('pool setup binds creator, funding ATA, deposit and canonical accounts to the selected wallet', async () => {
  const f = fixture(), plan = await poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup)
  const ix = plan.transaction.instructions[0]
  assert(ix.programId.equals(program)); assert(ix.keys[0].pubkey.equals(f.wallet)); assert(ix.keys[0].isSigner)
  assert(ix.keys[2].pubkey.equals(tokenAddress(f.wallet, f.mint)))
  assert(ix.data.subarray(0, 8).equals(tag('global:create_pool')))
  assert.equal(ix.data.length, 165)
  assert.equal(ix.data[164], 0)
  const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), ix.keys[4].pubkey.toBuffer()], program)
  assert(ix.keys[5].pubkey.equals(control) && ix.keys[5].isWritable)
  assert(ix.keys[8].pubkey.equals(plan.member))
  assert.equal(ix.data.readBigUInt64LE(28), 10_000_000n)
  assert.equal(ix.data.readBigUInt64LE(36), 1_000_000n)
  assert.equal(ix.keys.filter(k => k.isSigner).length, 1)
  f.token.data.writeBigUInt64LE(10_000_000n, 64)
  await assert.rejects(() => poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup), /Insufficient deployment USDC/)
  f.token.data[0] ^= 1
  await assert.rejects(() => poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup), /Fund the selected wallet/)
  f.config.data[104] = 1
  await assert.rejects(() => poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup), /paused/)
  f.config.data[104] = 0; f.config.data[0] ^= 1
  await assert.rejects(() => poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup), /Invalid global/)
})
test('obsolete GlobalConfig and Member allocations are rejected', async () => {
  const f = fixture()
  f.config.data = Buffer.concat([f.config.data], 146)
  await assert.rejects(poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup), /Invalid global/)
  const account = { owner: program, data: Buffer.concat([memberBytes()], 333) }
  const connection = { getMultipleAccountsInfo: async () => [account] } as unknown as Connection
  await assert.rejects(walletMemberships(connection, program, [{ address: poolAddress, currentCycle: 9n }], new PublicKey(creator)), /unsupported Member/)
})
test('wallet membership comes from Member state and rejects wrong ownership and bindings', async () => {
  const account = { owner: program, data: memberBytes() }, wallet = new PublicKey(creator)
  const connection = { getMultipleAccountsInfo: async () => [account] } as unknown as Connection
  assert.equal((await walletMemberships(connection, program, [{ address: poolAddress, currentCycle: 9n }], wallet)).get(poolAddress)?.role, 'Admin')
  account.data[40] ^= 1
  await assert.rejects(() => walletMemberships(connection, program, [{ address: poolAddress, currentCycle: 9n }], wallet), /does not match/)
  account.owner = USER_ACCOUNT_PROGRAM
  await assert.rejects(() => walletMemberships(connection, program, [{ address: poolAddress, currentCycle: 9n }], wallet), /invalid owner/)
})
test('pool receipts round trip exact payments and reject corrupt or substituted records', async () => {
  const f = fixture(), { transaction: _, ...receipt } = await poolSetupTransaction(f.connection, program, f.user, f.wallet, defaultPoolSetup)
  const raw = savePoolSetup(receipt, 'signature', 100)
  const loaded = loadPoolSetup(raw, f.wallet)
  assert(loaded.receipt.pool.equals(receipt.pool))
  assert(loaded.receipt.treasury?.equals(receipt.treasury))
  assert.equal(loaded.receipt.deposit, 10_000_000n)
  assert.equal(loaded.signature, 'signature')
  assert.throws(() => loadPoolSetup('{', f.wallet), SyntaxError)
  assert.throws(() => loadPoolSetup(raw, Keypair.generate().publicKey), /does not match/)
  for (const patch of [{ version: 2 }, { expiry: -1 }, { signature: '' }, { deposit: '1' }, { enrollmentFee: '0' }, { source: program.toBase58() }]) {
    assert.throws(() => loadPoolSetup(JSON.stringify({ ...JSON.parse(raw), ...patch }), f.wallet), /Invalid saved|does not match/)
  }
  assert.throws(() => savePoolSetup(receipt, '', 100), /Invalid pending/)
  assert.throws(() => savePoolSetup(receipt, 'signature', NaN), /Invalid pending/)
})

test('reloaded receipts recover after deposits, governance changes, pause and exit', async t => {
  const f = await recoveryFixture()
  const { receipt, signature } = f
  const pool = poolBytes()
  f.wallet.toBuffer().copy(pool, 48); tokenAddress(receipt.pool, receipt.mint).toBuffer().copy(pool, 80)
  pool.writeBigUInt64LE(10_000_000n, 128); pool.writeUInt32LE(5001, 136)
  const memberState = (options: Parameters<typeof memberBytes>[0]) => {
    const data = memberBytes(options)
    receipt.pool.toBuffer().copy(data, 8)
    f.wallet.toBuffer().copy(data, 40)
    return data
  }
  let member = memberState({ depositedTotal: receipt.deposit })
  const getAccountInfo = t.mock.method(f.connection, 'getAccountInfo', async () => ({ owner: program, data: pool }))
  const getMultipleAccountsInfo = t.mock.method(f.connection, 'getMultipleAccountsInfo', async () => [{ owner: program, data: member }])
  const recover = (raw: string) => {
    const saved = loadPoolSetup(raw, f.wallet)
    return checkPoolSetup(f.connection, program, saved.receipt, saved.signature, saved.expiry)
  }
  const raw = savePoolSetup(receipt, signature, 100)
  assert.equal(await recover(raw), 'verified')

  member = memberState({ depositedTotal: 12_000_000n, paused: true, status: 2 })
  pool.writeBigUInt64LE(15_000_000n, 128)
  pool.writeUInt32LE(6000, 136)
  pool.writeBigInt64LE(60n * 86400n, 164)
  const livePool = decodePoolAccountData(receipt.pool.toBase58(), pool)
  const liveMember = decodeVotingMember(receipt.member.toBase58(), member, 9n)
  assert.equal(livePool.voteThreshold, 6000)
  assert.equal(livePool.memberObligationAmountAtomic, 15_000_000n)
  assert.equal(livePool.cycleDurationSeconds, 60n * 86400n)
  assert.equal(liveMember.depositedTotal, 12_000_000n)
  assert.equal(liveMember.isPaused, true)
  assert.equal(liveMember.status, 'Exited')
  assert.equal(await recover(raw), 'verified')
  // A previously saved v1 receipt has no treasury, and the live treasury can change.
  Keypair.generate().publicKey.toBuffer().copy(f.config.data, 72)
  assert.equal(await recover(savePoolSetup({ ...receipt, treasury: undefined }, signature, 100)), 'verified')
  assert.equal(getAccountInfo.mock.callCount(), 0)
  assert.equal(getMultipleAccountsInfo.mock.callCount(), 0)
})

test('recovery rejects substituted transaction signatures, programs, arguments and accounts', async () => {
  const f = await recoveryFixture()
  const { receipt, response, signature, transaction } = f
  const recover = (saved = receipt) => checkPoolSetup(f.connection, program, saved, signature, 100)
  for (const field of ['source', 'member', 'mint', 'wallet', 'pool', 'treasury'] as const) {
    await assert.rejects(() => recover({ ...receipt, [field]: Keypair.generate().publicKey }), /does not match the approved/)
  }
  for (const params of [{ memberCap: 36 }, { voteThreshold: 6000 }, { obligation: '12' }, { minimumDeposit: '9' }, { cycleDays: 14 }]) {
    await assert.rejects(() => recover({ ...receipt, params: { ...receipt.params, ...params } }), /Confirmed transaction does not match/)
  }
  response.transaction.signatures[0] = 'different'
  await assert.rejects(() => recover(), /Transaction signature does not match/)
  response.transaction.signatures[0] = signature

  const [creation] = transaction.instructions
  const compile = (...instructions: TransactionInstruction[]) => new Transaction({
    feePayer: f.wallet, recentBlockhash: transaction.recentBlockhash,
  }).add(...instructions).compileMessage()
  for (const index of [1, 3, 5, 7, 8]) {
    const keys = creation.keys.map((key, i) => i === index ? { ...key, pubkey: Keypair.generate().publicKey } : key)
    response.transaction.message = compile(new TransactionInstruction({ ...creation, keys }))
    await assert.rejects(() => recover(), /Confirmed transaction does not match/)
  }
  const wrongData = Buffer.from(creation.data)
  wrongData[0] ^= 1
  for (const instructions of [
    [new TransactionInstruction({ ...creation, programId: Keypair.generate().publicKey })],
    [new TransactionInstruction({ ...creation, data: wrongData })],
    [creation, creation],
  ]) {
    response.transaction.message = compile(...instructions)
    await assert.rejects(() => recover(), /Confirmed transaction does not match/)
  }
})

test('pending recovery retains uncertain receipts and permits retries after definite failure or expiry', async () => {
  const f = await recoveryFixture()
  const { receipt, signature, response } = f
  let status: SignatureStatus | null = null
  let transaction: TransactionResponse | null = null
  let height = 50
  f.connection.getSignatureStatuses = async () => ({ context: { slot: 1 }, value: [status] })
  f.connection.getTransaction = async () => transaction
  f.connection.getBlockHeight = async commitment => { assert.equal(commitment, 'finalized'); return height }
  f.connection.getAccountInfo = async () => null
  const recover = () => checkPoolSetup(f.connection, program, receipt, signature, 100)
  assert.equal(await recover(), 'pending')
  height = 101
  const err = { InstructionError: [0, 'Custom'] }
  status = { ...f.status, err, confirmationStatus: 'processed' }
  assert.equal(await recover(), 'pending')
  status.confirmationStatus = 'confirmed'
  assert.equal(await recover(), 'retryable')
  status = f.status
  assert.equal(await recover(), 'pending')
  transaction = { ...response, meta: null }
  assert.equal(await recover(), 'pending')

  status = null
  transaction = null
  assert.equal(await recover(), 'retryable')
  const pool = { owner: program, data: poolBytes(), executable: false, lamports: 1 }
  f.connection.getAccountInfo = async (address, commitment) => {
    assert(address.equals(receipt.pool))
    assert.equal(commitment, 'finalized')
    return pool
  }
  assert.equal(await recover(), 'retryable', 'a conflicting creator took the expected pool ID')
  f.wallet.toBuffer().copy(pool.data, 48)
  assert.equal(await recover(), 'pending', 'a matching live creator alone cannot verify the saved transaction')
  pool.owner = USER_ACCOUNT_PROGRAM
  await assert.rejects(recover, /Pool account has an invalid owner/)

  transaction = { ...response, meta: { ...response.meta!, err } }
  assert.equal(await recover(), 'retryable')
  status = f.status
  await assert.rejects(recover, /RPC returned conflicting results/)
  status = null
  transaction = response
  assert.equal(await recover(), 'verified', 'transaction history is sufficient when the signature index is missing')
  await assert.rejects(() => checkPoolSetup(f.connection, program, receipt, '', 0), /Invalid pending/)
})
