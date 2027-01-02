import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { InvalidKeyFormat, getStoredWalletSecret, importKeypairFromSecret, STORAGE_KEY_WALLET_SECRET } from './in-browser-wallet.ts'

export const walletStorageLock = 'comfi:wallet-storage'
export const idleMs = 5 * 60_000
export type PendingWallet = { genesis: string; linkedWallet?: string; profile?: string }
const encoder = new TextEncoder()
const format = 'comfi-wallet-v1'
const invalid = 'Invalid wallet backup or password.'
const changed = 'A wallet is already saved. Reopen it to continue.'

function validate(pending: PendingWallet) {
  if (!pending?.genesis || (pending.linkedWallet !== undefined && !pending.profile)) throw new Error('Invalid pending wallet setup.')
  new PublicKey(pending.genesis)
  if (pending.linkedWallet !== undefined) new PublicKey(pending.linkedWallet)
  if (pending.profile !== undefined) new PublicKey(pending.profile)
}

function legacy(raw: string) {
  if (!raw.startsWith('{')) return { pair: importKeypairFromSecret(raw), pending: undefined }
  const { secret, pending } = JSON.parse(raw)
  validate(pending)
  return { pair: importKeypairFromSecret(secret), pending: pending as PendingWallet }
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
}

function envelope(raw: string) {
  if (raw.length > 4096) throw new Error(invalid)
  const { version, salt, iv, ciphertext } = JSON.parse(raw)
  const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0))
  if (version !== format || JSON.stringify({ version, salt, iv, ciphertext }) !== raw ||
      decode(salt).length !== 16 || decode(iv).length !== 12 || decode(ciphertext).length < 16 ||
      [salt, iv, ciphertext].some(value => encode(decode(value)) !== value)) throw new Error(invalid)
  return { salt: decode(salt), iv: decode(iv), ciphertext: decode(ciphertext) }
}

export function walletStatus(storage: Storage) {
  const raw = getStoredWalletSecret(storage)
  if (raw === null) return 'empty'
  if (raw.startsWith('{') && JSON.parse(raw)?.version !== undefined) {
    envelope(raw)
    return 'locked'
  }
  legacy(raw)
  return 'legacy'
}

// Only a known input-format failure permits explicit recovery in place.
// Preserve recognizable envelopes and pending keys even if this build cannot open them.
function requireDamagedRecord(raw: string) {
  if (raw.startsWith('{')) {
    let record
    try {
      record = JSON.parse(raw)
    } catch {
      throw new Error('Stored wallet is unreadable. Restore the backup in a separate browser profile.')
    }
    if ('secret' in record || 'version' in record || 'ciphertext' in record) throw new Error(changed)
    return
  }
  try {
    importKeypairFromSecret(raw)
  } catch (error) {
    if (error instanceof InvalidKeyFormat) return
    throw error
  }
  throw new Error(changed)
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

function params(iv: Uint8Array<ArrayBuffer>) {
  return { name: 'AES-GCM', iv, additionalData: encoder.encode(format) }
}

type Keys = { pair: Keypair; key: CryptoKey; salt: Uint8Array }
async function seal({ pair, key, salt }: Keys, pending?: PendingWallet) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = encoder.encode(JSON.stringify({ secret: encode(pair.secretKey), pending }))
  const data = await crypto.subtle.encrypt(params(iv), key, bytes)
  return JSON.stringify({ version: format, salt: encode(salt), iv: encode(iv), ciphertext: encode(new Uint8Array(data)) })
}

async function decrypt(raw: string, password: string) {
  const { salt, iv, ciphertext } = envelope(raw)
  const key = await derive(password, salt)
  const data = await crypto.subtle.decrypt(params(iv), key, ciphertext)
  const { secret, pending } = JSON.parse(new TextDecoder().decode(data))
  if (pending !== undefined) validate(pending)
  const pair = Keypair.fromSecretKey(Uint8Array.from(atob(secret), c => c.charCodeAt(0)))
  return { keys: { pair, key, salt }, pending: pending as PendingWallet | undefined }
}

type Request = { action: 'create'; pending: PendingWallet } | { action: 'unlock' } | { action: 'import'; backup: string }

// Derive outside the Web Lock. Compare the original record again inside it before publishing.
export async function openWallet(storage: Storage, password: string, request: Request,
  commit: (write: () => void) => Promise<void>) {
  if (typeof password !== 'string' || password.trim().length < 12) throw new Error('Use at least 12 characters for the wallet password.')
  const original = getStoredWalletSecret(storage)
  let existingEnvelope: string | undefined
  let keys: Keys
  let pending: PendingWallet | undefined
  if (request.action === 'create') {
    if (original !== null) throw new Error(changed)
    validate(request.pending)
    pending = request.pending
    const salt = crypto.getRandomValues(new Uint8Array(16))
    keys = { pair: Keypair.generate(), key: await derive(password, salt), salt }
  } else {
    if (request.action === 'import' && original !== null) requireDamagedRecord(original)
    const raw = request.action === 'unlock' ? original : request.backup.trim()
    if (!raw || raw.length > 4096) throw new Error(invalid)
    try {
      if (raw.startsWith('{') && (request.action === 'import' || JSON.parse(raw).version !== undefined)) {
        const opened = await decrypt(raw, password)
        if (request.action === 'unlock') existingEnvelope = raw
        keys = opened.keys
        pending = opened.pending
      } else {
        const decoded = legacy(raw)
        pending = decoded.pending
        const salt = crypto.getRandomValues(new Uint8Array(16))
        keys = { pair: decoded.pair, key: await derive(password, salt), salt }
      }
    } catch {
      // Never forward decoder details (which may include fragments of a private key).
      throw new Error(invalid)
    }
  }
  const raw = existingEnvelope ?? await seal(keys, pending)
  await commit(() => {
    if (getStoredWalletSecret(storage) !== original) throw new Error(changed)
    if (original !== raw) storage.setItem(STORAGE_KEY_WALLET_SECRET, raw)
  })
  return session(storage, raw, keys, pending)
}

function session(storage: Storage, raw: string, keys: Keys | undefined, pending?: PendingWallet) {
  const address = keys!.pair.publicKey.toBase58()
  let expires = Date.now() + idleMs
  function current() {
    if (!keys || Date.now() >= expires || getStoredWalletSecret(storage) !== raw) {
      keys = undefined
      throw new Error('Wallet locked or changed. Unlock it again.')
    }
    return keys
  }
  // Caller holds walletStorageLock during setup transitions.
  async function save(next?: PendingWallet) {
    const updated = await seal(current(), next)
    current()
    storage.setItem(STORAGE_KEY_WALLET_SECRET, updated)
    raw = updated
    pending = next
  }
  return {
    address,
    get pending() { return pending },
    lock() { keys = undefined },
    active() {
      return Boolean(keys && Date.now() < expires && getStoredWalletSecret(storage) === raw)
    },
    touch() { current(); expires = Date.now() + idleMs },
    sign(tx: Transaction) {
      const { pair } = current()
      if (!tx?.feePayer || !tx.instructions.length) throw new Error('Missing wallet transaction.')
      // Never pass the signer to an object supplied by a caller or browser extension.
      const signed = Transaction.from(tx.serialize({ requireAllSignatures: false }))
      signed.partialSign(pair)
      return signed
    },
    async backup() {
      // A portable backup must remain usable after onboarding finishes.
      const backup = await seal(current())
      current()
      return backup
    },
    async bind(target: string, genesis: string, profile: string, linkedWallet?: string) {
      current()
      if (!pending || target !== address || pending.genesis !== genesis ||
          pending.linkedWallet !== linkedWallet || (pending.profile !== undefined && pending.profile !== profile)) {
        throw new Error('Resume setup with the original wallet, profile and localnet.')
      }
      new PublicKey(profile)
      if (!pending.profile) await save({ ...pending, profile })
    },
    async finish(target: string, profile: string) {
      if (!profile || target !== address || pending?.profile !== profile) throw new Error('The pending wallet or profile changed. Reopen setup.')
      await save()
    },
  }
}

export type WalletSession = Awaited<ReturnType<typeof openWallet>>
