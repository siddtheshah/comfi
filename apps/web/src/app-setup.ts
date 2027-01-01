import { PublicKey } from '@solana/web3.js'
import { generateNewKeypair, getStoredWalletSecret, importKeypairFromSecret, storeWalletSecret } from './in-browser-wallet.ts'

// Across tabs the availability check and write must run under the same
// exclusive lock. Never hold it during RPC, encryption or wallet approval.
export const walletStorageLock = 'comfi:wallet-storage'

export type PendingWallet = {
  genesis: string
  linkedWallet?: string
  profile?: string
}

// One atomic write keeps the local wallet recoverable together with its
// destination across cancellation, reload and uncertain RPC confirmation.
export function readAppWallet(storage: Storage) {
  const raw = getStoredWalletSecret(storage)
  if (raw === null) return { keypair: null, pending: undefined }
  if (!raw.startsWith('{')) return { keypair: importKeypairFromSecret(raw), pending: undefined }
  const { secret, pending } = JSON.parse(raw) as { secret: string; pending: PendingWallet }
  if (!pending?.genesis || (pending.linkedWallet !== undefined && !pending.profile)) throw new Error('Invalid pending wallet setup.')
  new PublicKey(pending.genesis)
  if (pending.linkedWallet !== undefined) new PublicKey(pending.linkedWallet)
  if (pending.profile !== undefined) new PublicKey(pending.profile)
  return { keypair: importKeypairFromSecret(secret), pending }
}

export function beginAppWallet(storage: Storage, genesis: string, existing?: { profile: string; linkedWallet: string }) {
  if (getStoredWalletSecret(storage) !== null) throw new Error('A wallet is already saved. Reopen it to continue.')
  new PublicKey(genesis)
  if (existing) { new PublicKey(existing.profile); new PublicKey(existing.linkedWallet) }
  const { keypair, exportData } = generateNewKeypair()
  const pending = { genesis, ...existing }
  storeWalletSecret(JSON.stringify({ secret: exportData.secretKeyBase58, pending }), storage)
  return { keypair, pending }
}

export function bindAppWallet(storage: Storage, address: string, genesis: string, profile: string, linkedWallet?: string) {
  const { keypair, pending } = readAppWallet(storage)
  if (!pending || keypair?.publicKey.toBase58() !== address || pending.genesis !== genesis ||
      pending.linkedWallet !== linkedWallet || (pending.profile !== undefined && pending.profile !== profile)) {
    throw new Error('Resume setup with the original wallet, profile and localnet.')
  }
  new PublicKey(profile)
  const raw = getStoredWalletSecret(storage)!
  if (!pending.profile) storeWalletSecret(JSON.stringify({ ...JSON.parse(raw), pending: { ...pending, profile } }), storage)
}
