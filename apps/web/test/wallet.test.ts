import { openWallet, walletStatus, idleMs } from '../src/app-setup.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Connection, Keypair, PublicKey } from '@solana/web3.js'
import {
  exportKeypair,
  fetchDeploymentUsdcMint,
  fetchSolBalance,
  fetchUsdcBalance,
  fromBase58,
  generateNewKeypair,
  getStoredWalletSecret,
  importKeypairFromSecret,
  requestSolAirdrop,
  STORAGE_KEY_WALLET_SECRET,
  TOKEN_PROGRAM_ID,
} from '../src/in-browser-wallet.ts'
import { toBase58 } from '../src/solana.ts'

test('Base58 encoding and decoding round-trips correctly', () => {
  const original = new Uint8Array([1, 2, 3, 4, 5, 255, 0, 128, 42])
  const encoded = toBase58(original)
  const decoded = fromBase58(encoded)
  assert.deepEqual(decoded, original)
  assert.deepEqual(fromBase58('1'.repeat(64)), new Uint8Array(64))
})

test('fromBase58 rejects invalid and empty inputs without evading failures', () => {
  assert.throws(() => fromBase58(''), {
    message: /Invalid base58 string: input must be a non-empty string/,
  })
  assert.throws(() => fromBase58('   '), {
    message: /Invalid base58 string: input must be a non-empty string/,
  })
  // '0', 'O', 'I', 'l' are invalid base58 characters
  assert.throws(() => fromBase58('23450678'), {
    message: /Invalid base58 character '0'/,
  })
  assert.throws(() => fromBase58('2345O678'), {
    message: /Invalid base58 character 'O'/,
  })
})

test('generateNewKeypair generates a valid Solana keypair with complete export formats', () => {
  const { keypair, exportData } = generateNewKeypair()

  assert.equal(keypair.secretKey.length, 64)
  assert.equal(typeof exportData.publicKeyBase58, 'string')
  assert.ok(exportData.publicKeyBase58.length >= 32)
  assert.equal(exportData.publicKeyBase58, keypair.publicKey.toBase58())

  assert.equal(typeof exportData.secretKeyBase58, 'string')
  assert.equal(typeof exportData.secretKeyJson, 'string')

  const parsedJson = JSON.parse(exportData.secretKeyJson)
  assert.ok(Array.isArray(parsedJson))
  assert.equal(parsedJson.length, 64)
})

test('exportKeypair correctly exports keypair to Base58 and JSON formats', () => {
  const keypair = Keypair.generate()
  const exported = exportKeypair(keypair)

  assert.equal(exported.publicKeyBase58, keypair.publicKey.toBase58())
  assert.equal(exported.secretKeyBase58, toBase58(keypair.secretKey))

  const parsedArray = JSON.parse(exported.secretKeyJson)
  assert.deepEqual(parsedArray, Array.from(keypair.secretKey))
})

test('exportKeypair rejects invalid keypair parameter', () => {
  assert.throws(() => {
    exportKeypair(null as any)
  }, { message: /Invalid keypair provided for export/ })

  assert.throws(() => {
    exportKeypair({} as any)
  }, { message: /Invalid keypair provided for export/ })
})

test('importKeypairFromSecret restores keypair from Base58 64-byte secret key', () => {
  const original = Keypair.generate()
  const base58Secret = toBase58(original.secretKey)

  const restored = importKeypairFromSecret(base58Secret)
  assert.equal(restored.publicKey.toBase58(), original.publicKey.toBase58())
  assert.deepEqual(restored.secretKey, original.secretKey)
})

test('importKeypairFromSecret restores keypair from 32-byte seed in Base58', () => {
  const original = Keypair.generate()
  const seed = original.secretKey.subarray(0, 32)
  const base58Seed = toBase58(seed)

  const restored = importKeypairFromSecret(base58Seed)
  assert.equal(restored.publicKey.toBase58(), original.publicKey.toBase58())
})

test('importKeypairFromSecret restores keypair from JSON array format', () => {
  const original = Keypair.generate()
  const jsonStr = JSON.stringify(Array.from(original.secretKey))

  const restored = importKeypairFromSecret(jsonStr)
  assert.equal(restored.publicKey.toBase58(), original.publicKey.toBase58())
  assert.deepEqual(restored.secretKey, original.secretKey)
})

test('importKeypairFromSecret escalates on invalid secret key inputs', () => {
  assert.throws(() => importKeypairFromSecret(''), {
    message: /Secret key input cannot be empty/,
  })
  assert.throws(() => importKeypairFromSecret('   '), {
    message: /Secret key input cannot be empty/,
  })
  // Malformed JSON
  assert.throws(() => importKeypairFromSecret('[1, 2, notANumber]'), {
    message: /Invalid JSON format/,
  })
  // Valid JSON but not an array of byte ints
  assert.throws(() => importKeypairFromSecret('[1, -5, 3]'), {
    message: /Invalid byte at index 1: must be an integer between 0 and 255/,
  })
  assert.throws(() => importKeypairFromSecret('[1, 300, 3]'), {
    message: /Invalid byte at index 1: must be an integer between 0 and 255/,
  })
  // Wrong byte length (e.g. 5 bytes)
  assert.throws(() => importKeypairFromSecret('[1, 2, 3, 4, 5]'), {
    message: /Invalid secret key byte length: expected 32-byte seed or 64-byte secret key, got 5 bytes/,
  })
})

function walletStorage(t: TestContext, initial: string | null = null) {
  const entries = new Map<string, string>()
  if (initial !== null) entries.set(STORAGE_KEY_WALLET_SECRET, initial)
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: t.mock.fn((key: string, value: string) => { entries.set(key, value) }),
    removeItem: t.mock.fn((key: string) => { entries.delete(key) }),
    clear: t.mock.fn(() => { entries.clear() }),
    key: (index: number) => Array.from(entries.keys())[index] ?? null,
    get length() { return entries.size },
  } satisfies Storage
}

test('walletStatus rejects malformed, empty, and unsupported legacy data and preserves the value', t => {
  for (const [stored, error] of [
    ['', /Secret key input cannot be empty/],
    ['[1,invalid]', /Invalid JSON format/],
    ['{"secretKey":[1,2]}', /Invalid pending wallet setup/],
  ] as const) {
    const storage = walletStorage(t, stored)
    assert.throws(() => walletStatus(storage), error)
    assert.equal(storage.getItem(STORAGE_KEY_WALLET_SECRET), stored)
    assert.equal(storage.setItem.mock.callCount(), 0)
  }
})

test('walletStatus propagates decoder failures for an existing key', async t => {
  const stored = exportKeypair(Keypair.generate()).secretKeyBase58
  const storage = walletStorage(t, stored)
  const backup = toBase58(Keypair.generate().secretKey.slice(0, 32))
  t.mock.method(Keypair, 'fromSecretKey', () => { throw new Error('Key decoder unavailable') })
  assert.throws(() => walletStatus(storage), { message: 'Key decoder unavailable' })
  await assert.rejects(openWallet(storage, password, { action: 'import', backup }, commit), { message: 'Key decoder unavailable' })
  assert.equal(storage.getItem(STORAGE_KEY_WALLET_SECRET), stored)
  assert.equal(storage.setItem.mock.callCount(), 0)
})

test('fetchSolBalance escalates on missing or invalid parameters', async () => {
  await assert.rejects(
    async () => {
      await fetchSolBalance('', '11111111111111111111111111111111')
    },
    { message: /Missing or invalid rpcUrl/ }
  )

  await assert.rejects(
    async () => {
      await fetchSolBalance('http://127.0.0.1:8899', '')
    },
    { message: /Missing or invalid publicKey/ }
  )

  await assert.rejects(
    async () => {
      await fetchSolBalance('http://127.0.0.1:8899', 'invalid-pubkey-format')
    },
    { message: /Non-base58 character/ }
  )
})

const rpcUrl = 'http://127.0.0.1:8899'
const wallet = Keypair.generate().publicKey.toBase58()
const usdcMint = Keypair.generate().publicKey.toBase58()
const otherMint = Keypair.generate().publicKey.toBase58()

test('fetchUsdcBalance escalates on missing or invalid parameters', async () => {
  await assert.rejects(
    async () => {
      await fetchUsdcBalance('', wallet, usdcMint)
    },
    { message: /Missing or invalid rpcUrl/ }
  )

  await assert.rejects(
    async () => {
      await fetchUsdcBalance(rpcUrl, '', usdcMint)
    },
    { message: /Missing or invalid publicKey/ }
  )
  await assert.rejects(fetchUsdcBalance(rpcUrl, wallet, ''), { message: /Missing or invalid USDC mint/ })
  await assert.rejects(fetchUsdcBalance(rpcUrl, wallet, 'invalid-mint'), { message: /Non-base58 character/ })
})

function tokenAccount(mint: string, amount: string, decimals = 6) {
  return {
    pubkey: Keypair.generate().publicKey.toBase58(),
    account: {
      owner: TOKEN_PROGRAM_ID,
      data: {
        parsed: {
          type: 'account',
          info: { mint, owner: wallet, tokenAmount: { amount, decimals, uiAmount: null, uiAmountString: '0' } },
        },
      },
    },
  }
}

test('fetchUsdcBalance filters the configured mint and adds atomic balances before rounding', async t => {
  const accounts = [tokenAccount(usdcMint, '9007199254740000'), tokenAccount(otherMint, '42', 9), tokenAccount(usdcMint, '5000')]
  const fetchRpc = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const rpc = JSON.parse(String(init.body))
    assert.equal(rpc.method, 'getTokenAccountsByOwner')
    assert.deepEqual(rpc.params, [wallet, { mint: usdcMint }, { encoding: 'jsonParsed', commitment: 'confirmed' }])
    return Response.json({ result: { value: accounts } })
  })
  assert.equal(await fetchUsdcBalance(rpcUrl, wallet, usdcMint), '$9,007,199,254.75')
  assert.equal(fetchRpc.mock.callCount(), 1)
})

test('fetchUsdcBalance returns zero when the wallet has no accounts for the configured mint', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: { value: [] } }))
  assert.equal(await fetchUsdcBalance(rpcUrl, wallet, usdcMint), '$0.00')
})

test('fetchUsdcBalance rejects malformed account data and missing RPC results', async t => {
  let json: unknown
  t.mock.method(globalThis, 'fetch', async () => Response.json(json))
  for (const [response, error] of [
    [{ result: {} }, /missing token accounts/],
    [{ result: { value: [null] } }, /missing token account mint/],
    [{ result: { value: [tokenAccount(usdcMint, '5abc')] } }, /malformed USDC token account/],
    [{ result: { value: [tokenAccount(usdcMint, '50000', 2)] } }, /malformed USDC token account/],
    [{ result: { value: [tokenAccount(usdcMint, '18446744073709551616')] } }, /amount exceeds the SPL Token limit/],
    [{ error: { message: 'Node unavailable' } }, /Solana RPC error when querying token accounts: Node unavailable/],
  ] as const) {
    json = response
    await assert.rejects(fetchUsdcBalance(rpcUrl, wallet, usdcMint), error)
  }
})

test('fetchDeploymentUsdcMint verifies the selected program config and mint account', async t => {
  const connection = new Connection(rpcUrl)
  const program = Keypair.generate().publicKey
  const mint = new PublicKey(usdcMint)
  const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
  const configData = Buffer.alloc(114)
  Buffer.from('95089ccaa0fcb0d9', 'hex').copy(configData)
  mint.toBuffer().copy(configData, 40)
  const mintData = Buffer.alloc(82)
  mintData[44] = 6
  mintData[45] = 1
  const config = { owner: program, data: configData, executable: false, lamports: 1 }
  const mintAccount = { owner: new PublicKey(TOKEN_PROGRAM_ID), data: mintData, executable: false, lamports: 1 }
  let globalAccount: typeof config | null = config
  const getAccountInfo = t.mock.method(connection, 'getAccountInfo', async (address: PublicKey) => {
    if (address.equals(global)) return globalAccount
    assert.ok(address.equals(mint))
    return mintAccount
  })
  await assert.rejects(fetchDeploymentUsdcMint(connection, 'invalid-program-id'), /Non-base58 character/)
  assert.equal(getAccountInfo.mock.callCount(), 0)
  assert.equal(await fetchDeploymentUsdcMint(connection, program.toBase58()), usdcMint)
  assert.equal(getAccountInfo.mock.callCount(), 2)
  mintData[44] = 9
  await assert.rejects(fetchDeploymentUsdcMint(connection, program.toBase58()), /initialized SPL Token mint with six decimals/)
  configData[0] = 0
  await assert.rejects(fetchDeploymentUsdcMint(connection, program.toBase58()), /Invalid ComFi global configuration/)
  globalAccount = null
  await assert.rejects(fetchDeploymentUsdcMint(connection, program.toBase58()), /ComFi USDC is not configured/)
})

test('requestSolAirdrop escalates on missing or invalid parameters', async () => {
  await assert.rejects(
    async () => {
      await requestSolAirdrop('', '11111111111111111111111111111111', 1)
    },
    { message: /Missing or invalid rpcUrl/ }
  )

  await assert.rejects(
    async () => {
      await requestSolAirdrop('http://127.0.0.1:8899', '11111111111111111111111111111111', -1)
    },
    { message: /Invalid solAmount for airdrop/ }
  )

  await assert.rejects(
    async () => {
      await requestSolAirdrop('http://127.0.0.1:8899', '11111111111111111111111111111111', 0)
    },
    { message: /Invalid solAmount for airdrop/ }
  )
})

const password = 'independent wallet password'
const commit = async (write: () => void) => write()
const address = () => Keypair.generate().publicKey.toBase58()
const locked = { message: 'Wallet locked or changed. Unlock it again.' }
const invalidBackup = { message: 'Invalid wallet backup or password.' }

test('encrypted setup pins wallet, profile, signer and chain across reload and finish', async t => {
  const storage = walletStorage(t)
  const genesis = address(), profile = address(), linkedWallet = address()
  const create = (chain: string) => openWallet(storage, password, {
    action: 'create', pending: { genesis: chain, profile, linkedWallet },
  }, commit)
  assert.equal(walletStatus(storage), 'empty')
  await assert.rejects(create('bad'), { message: 'Invalid public key input' })
  const first = await create(genesis)
  const wallet = first.address
  assert.equal(walletStatus(storage), 'locked')
  await assert.rejects(create(genesis), { message: 'A wallet is already saved. Reopen it to continue.' })
  const raw = getStoredWalletSecret(storage)
  for (const [target, chain, account, payer] of [
    [address(), genesis, profile, linkedWallet], [wallet, address(), profile, linkedWallet],
    [wallet, genesis, address(), linkedWallet], [wallet, genesis, profile, address()], [wallet, genesis, profile],
  ]) {
    await assert.rejects(first.bind(target, chain, account, payer), { message: 'Resume setup with the original wallet, profile and localnet.' })
  }
  await assert.rejects(first.finish(wallet, genesis), { message: 'The pending wallet or profile changed. Reopen setup.' })
  await assert.rejects(openWallet(storage, password + '!', { action: 'unlock' }, commit), invalidBackup)
  assert.equal(getStoredWalletSecret(storage), raw)
  const resumed = await openWallet(storage, password, { action: 'unlock' }, commit)
  assert.deepEqual(resumed.pending, { genesis, profile, linkedWallet })
  await resumed.finish(wallet, profile)
  assert.equal(first.active(), false)
  await assert.rejects(first.backup(), locked)
  assert.equal((await openWallet(storage, password, { action: 'unlock' }, commit)).pending, undefined)
})

test('setup retries preserve the first profile and wallet, concurrent writes fail closed', async t => {
  const storage = walletStorage(t)
  const genesis = address(), profile = address()
  const request = { action: 'create' as const, pending: { genesis } }
  const results = await Promise.allSettled([1, 2].map(() => openWallet(storage, password, request, commit)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.find(result => result.status === 'rejected')?.reason.message, 'A wallet is already saved. Reopen it to continue.')
  const saved = await openWallet(storage, password, { action: 'unlock' }, commit)
  await saved.bind(saved.address, genesis, profile)
  await saved.bind(saved.address, genesis, profile)
  await assert.rejects(saved.bind(saved.address, genesis, genesis), { message: 'Resume setup with the original wallet, profile and localnet.' })
  const resumed = await openWallet(storage, password, { action: 'unlock' }, commit)
  assert.equal(resumed.pending?.profile, profile)
  assert.equal(resumed.address, saved.address)
})

test('legacy keys require encryption, portable backups authenticate before writing', async t => {
  const pair = Keypair.generate()
  const { secretKeyBase58, secretKeyJson } = exportKeypair(pair)
  for (const secret of [secretKeyJson, secretKeyBase58]) {
    const storage = walletStorage(t, secret)
    assert.equal(walletStatus(storage), 'legacy')
    await assert.rejects(openWallet(storage, 'short', { action: 'unlock' }, commit), { message: 'Use at least 12 characters for the wallet password.' })
    assert.equal(getStoredWalletSecret(storage), secret)
    const wallet = await openWallet(storage, password, { action: 'unlock' }, commit)
    const backup = await wallet.backup()
    const raw = getStoredWalletSecret(storage)!
    assert.notEqual(raw, backup)
    for (const value of [backup, raw, JSON.stringify(wallet)]) {
      for (const sensitive of [secretKeyBase58, secretKeyJson, password, Buffer.from(pair.secretKey).toString('base64')]) {
        assert.ok(!value.includes(sensitive))
      }
    }
    const target = walletStorage(t, 'damaged')
    const restore = (backup: string, pass = password) => openWallet(target, pass, { action: 'import', backup }, commit)
    for (const field of ['iv', 'salt', 'ciphertext', 'version']) {
      const data = JSON.parse(backup)
      data[field] = (data[field][0] === 'A' ? 'B' : 'A') + data[field].slice(1)
      await assert.rejects(restore(JSON.stringify(data)), invalidBackup)
    }
    await assert.rejects(restore(backup, password + '!'), invalidBackup)
    assert.equal(getStoredWalletSecret(target), 'damaged')
    const restored = await restore(backup)
    assert.equal(restored.address, pair.publicKey.toBase58())
    await assert.rejects(restore(secret), { message: 'A wallet is already saved. Reopen it to continue.' })
    restored.lock()
    await assert.rejects(restored.backup(), locked)
  }
})

test('late input cannot revive an idle signer even when timers are suspended', async t => {
  const wallet = await openWallet(walletStorage(t), password, { action: 'create', pending: { genesis: address() } }, commit)
  assert.throws(() => wallet.sign(null!), { message: 'Missing wallet transaction.' })
  const start = Date.now()
  const clock = t.mock.method(Date, 'now', () => start + idleMs - 100)
  wallet.touch()
  clock.mock.mockImplementation(() => start + idleMs)
  assert.ok(wallet.active())
  clock.mock.mockImplementation(() => start + idleMs * 2)
  assert.throws(() => wallet.touch(), locked)
  assert.throws(() => wallet.sign(null!), locked)
  await assert.rejects(wallet.backup(), locked)
})

test('recovery preserves unknown wallet versions and incomplete stored JSON', async t => {
  const backup = toBase58(Keypair.generate().secretKey)
  for (const [raw, message] of [
    ['{"version":2}', 'A wallet is already saved. Reopen it to continue.'],
    ['{"secret":', 'Stored wallet is unreadable. Restore the backup in a separate browser profile.'],
  ]) {
    const storage = walletStorage(t, raw)
    await assert.rejects(openWallet(storage, password, { action: 'import', backup }, commit), { message })
    assert.equal(getStoredWalletSecret(storage), raw)
  }
})
