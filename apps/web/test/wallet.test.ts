import { beginAppWallet, bindAppWallet, readAppWallet } from '../src/app-setup.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Connection, Keypair, PublicKey } from '@solana/web3.js'
import {
  clearStoredWalletSecret,
  exportKeypair,
  fetchDeploymentUsdcMint,
  fetchSolBalance,
  fetchUsdcBalance,
  fromBase58,
  generateNewKeypair,
  getOrCreateInBrowserKeypair,
  getStoredWalletSecret,
  importKeypairFromSecret,
  requestSolAirdrop,
  STORAGE_KEY_WALLET_SECRET,
  storeWalletSecret,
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

test('mock storage persists and clears wallet secret', () => {
  const store: Record<string, string> = {}
  const mockStorage = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, val: string) => { store[key] = val },
    removeItem: (key: string) => { delete store[key] },
    clear: () => { Object.keys(store).forEach(k => delete store[k]) },
    key: (i: number) => Object.keys(store)[i] ?? null,
    length: 0,
  } as unknown as Storage

  assert.equal(getStoredWalletSecret(mockStorage), null)

  const original = Keypair.generate()
  const secret = toBase58(original.secretKey)
  storeWalletSecret(secret, mockStorage)

  assert.equal(getStoredWalletSecret(mockStorage), secret)

  clearStoredWalletSecret(mockStorage)
  assert.equal(getStoredWalletSecret(mockStorage), null)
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

test('getOrCreateInBrowserKeypair generates and persists a key when the slot is absent', t => {
  const storage = walletStorage(t)
  const keypair = getOrCreateInBrowserKeypair(storage)
  assert.equal(storage.getItem(STORAGE_KEY_WALLET_SECRET), exportKeypair(keypair).secretKeyBase58)
  assert.equal(storage.setItem.mock.callCount(), 1)
})

test('getOrCreateInBrowserKeypair loads valid stored formats without rewriting them', t => {
  const keypair = Keypair.generate()
  const { secretKeyBase58, secretKeyJson } = exportKeypair(keypair)
  for (const stored of [secretKeyBase58, secretKeyJson]) {
    const storage = walletStorage(t, stored)
    assert.deepEqual(getOrCreateInBrowserKeypair(storage).secretKey, keypair.secretKey)
    assert.equal(storage.getItem(STORAGE_KEY_WALLET_SECRET), stored)
    assert.equal(storage.setItem.mock.callCount(), 0)
  }
})

test('getOrCreateInBrowserKeypair rejects malformed, empty, and unsupported legacy data and preserves the value', t => {
  for (const [stored, error] of [
    ['', /Secret key input cannot be empty/],
    ['[1,invalid]', /Invalid JSON format/],
    ['{"secretKey":[1,2]}', /Invalid base58 character/],
  ] as const) {
    const storage = walletStorage(t, stored)
    assert.throws(() => getOrCreateInBrowserKeypair(storage), error)
    assert.equal(storage.getItem(STORAGE_KEY_WALLET_SECRET), stored)
    assert.equal(storage.setItem.mock.callCount(), 0)
  }
})

test('getOrCreateInBrowserKeypair propagates decoder failures for an existing key', t => {
  const stored = exportKeypair(Keypair.generate()).secretKeyBase58
  const storage = walletStorage(t, stored)
  t.mock.method(Keypair, 'fromSecretKey', () => { throw new Error('Key decoder unavailable') })
  assert.throws(() => getOrCreateInBrowserKeypair(storage), { message: 'Key decoder unavailable' })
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

test('app onboarding pins an interrupted setup to the same key, profile, signer and chain', t => {
  const address = () => Keypair.generate().publicKey.toBase58()
  const genesis = address(), profile = address(), linkedWallet = address()
  const storage = walletStorage(t)
  assert.equal(readAppWallet(storage).keypair, null)
  assert.throws(() => beginAppWallet(storage, 'bad'), { message: 'Invalid public key input' })
  assert.throws(() => beginAppWallet(storage, genesis, { profile, linkedWallet: '' }), { message: 'Invalid public key input' })
  assert.equal(storage.length, 0)
  const first = beginAppWallet(storage, genesis, { profile, linkedWallet })
  const wallet = first.keypair.publicKey.toBase58()
  bindAppWallet(storage, wallet, genesis, profile, linkedWallet)
  const raw = getStoredWalletSecret(storage)
  assert.throws(() => beginAppWallet(storage, genesis), { message: 'A wallet is already saved. Reopen it to continue.' })
  for (const [target, chain, account, payer] of [
    [address(), genesis, profile, linkedWallet], [wallet, address(), profile, linkedWallet],
    [wallet, genesis, address(), linkedWallet], [wallet, genesis, profile, address()], [wallet, genesis, profile],
  ]) {
    assert.throws(() => bindAppWallet(storage, target, chain, account, payer), { message: 'Resume setup with the original wallet, profile and localnet.' })
  }
  assert.equal(getStoredWalletSecret(storage), raw)
  assert.deepEqual(readAppWallet(storage).keypair?.secretKey, first.keypair.secretKey)
  assert.deepEqual(readAppWallet(storage).pending, { genesis, profile, linkedWallet })
  const malformed = walletStorage(t, '{"pending":{}}')
  assert.throws(() => readAppWallet(malformed), { message: 'Invalid pending wallet setup.' })
  assert.equal(getStoredWalletSecret(malformed), '{"pending":{}}')
})

test('new profile retries preserve the first selected profile and wallet', t => {
  const storage = walletStorage(t)
  const genesis = Keypair.generate().publicKey.toBase58()
  const target = beginAppWallet(storage, genesis).keypair.publicKey.toBase58()
  const profile = Keypair.generate().publicKey.toBase58()
  bindAppWallet(storage, target, genesis, profile)
  bindAppWallet(storage, target, genesis, profile)
  assert.equal(readAppWallet(storage).pending?.profile, profile)
  assert.throws(() => bindAppWallet(storage, target, genesis, genesis), { message: 'Resume setup with the original wallet, profile and localnet.' })
  assert.equal(readAppWallet(storage).keypair?.publicKey.toBase58(), target)
})
