import { PublicKey } from '@solana/web3.js'
import type {
  AdmissionMode,
  InvitationPayload,
  InvitationRecord,
} from './invitation-types.ts'
import { validateNetwork, type SolanaNetwork } from './network.ts'

export const INVITATIONS_STORAGE_KEY = 'comfi_member_invitations'
const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

/**
 * Strictly validates a Solana Base58 public key.
 * Escalates immediately on invalid or missing input without evasion.
 */
export function validateSolanaAddress(address: unknown, fieldName: string): string {
  if (typeof address !== 'string' || address.trim().length === 0) {
    throw new Error(`Missing or empty ${fieldName}. Expected a valid 32-44 character Base58 Solana public key.`)
  }
  const trimmed = address.trim()
  if (!BASE58_REGEX.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: '${address}'. Expected a valid 32-44 character Base58 Solana public key.`)
  }
  try {
    return new PublicKey(trimmed).toBase58()
  } catch {
    throw new Error(`Invalid ${fieldName}: expected a 32-byte Solana public key.`)
  }
}

/**
 * Storage helpers for browser localStorage with in-memory fallback for test environments.
 */
let memoryStorage: Record<string, InvitationRecord> = {}

type ChangeListener = () => void
const changeListeners = new Set<ChangeListener>()

/**
 * Registers a callback whenever invitations are updated or saved.
 * Returns an unregister function. Escalates if listener is not a function.
 */
export function onInvitationsChange(listener: ChangeListener): () => void {
  if (typeof listener !== 'function') {
    throw new Error('listener must be a function')
  }
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

export function loadInvitations(): Record<string, InvitationRecord> {
  if (typeof window !== 'undefined' && window.localStorage) {
    const raw = window.localStorage.getItem(INVITATIONS_STORAGE_KEY)
    if (raw) {
      return JSON.parse(raw) as Record<string, InvitationRecord>
    }
    return {}
  }
  return { ...memoryStorage }
}

export function saveInvitations(records: Record<string, InvitationRecord>): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(INVITATIONS_STORAGE_KEY, JSON.stringify(records))
  }
  memoryStorage = { ...records }
  for (const listener of changeListeners) {
    listener()
  }
}

export function clearInvitations(): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(INVITATIONS_STORAGE_KEY)
  }
  memoryStorage = {}
  for (const listener of changeListeners) {
    listener()
  }
}

export function getInvitationsForPool(poolAddress: string): InvitationRecord[] {
  const validatedPool = validateSolanaAddress(poolAddress, 'poolAddress')
  const all = loadInvitations()
  return Object.values(all)
    .filter(inv => inv.poolAddress === validatedPool)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  const b64 = btoa(bin)
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64url: string): string {
  if (!/^[A-Za-z0-9_-]{1,10000}$/.test(b64url) || b64url.length % 4 === 1) throw new Error('Invalid invitation token encoding.')
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/')
  while (b64.length % 4 !== 0) {
    b64 += '='
  }
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

/**
 * Encodes an invitation payload into a URL-safe Base64 token.
 */
export function encodeInvitationPayload(payload: InvitationPayload): string {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Missing invitation payload')
  }
  validateSolanaAddress(payload.poolAddress, 'payload.poolAddress')
  validateSolanaAddress(payload.inviterAddress, 'payload.inviterAddress')
  if (!payload.inviteId || typeof payload.inviteId !== 'string') {
    throw new Error('payload.inviteId must be a non-empty string')
  }
  if (!payload.poolName || typeof payload.poolName !== 'string') {
    throw new Error('payload.poolName must be a non-empty string')
  }

  const jsonString = JSON.stringify(payload)
  return toBase64Url(jsonString)
}

/**
 * Decodes and validates a URL-safe Base64 invitation token.
 * Escalates on corrupted, malformed, or expired tokens.
 */
export function decodeInvitationPayload(token: string): InvitationPayload {
  if (!token || typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('Invitation token must be a non-empty string')
  }

  const jsonString = fromBase64Url(token.trim())
  const parsed = JSON.parse(jsonString)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid invitation payload: not an object')
  }

  validateSolanaAddress(parsed.poolAddress, 'payload.poolAddress')
  validateSolanaAddress(parsed.inviterAddress, 'payload.inviterAddress')
  if (!parsed.inviteId || typeof parsed.inviteId !== 'string') {
    throw new Error('Decoded payload is missing inviteId')
  }
  if (!parsed.poolName || typeof parsed.poolName !== 'string') {
    throw new Error('Decoded payload is missing poolName')
  }
  if (!parsed.createdAt || typeof parsed.createdAt !== 'string') {
    throw new Error('Decoded payload is missing createdAt')
  }
  if (!parsed.expiresAt || typeof parsed.expiresAt !== 'string') {
    throw new Error('Decoded payload is missing expiresAt')
  }

  const expiresTime = new Date(parsed.expiresAt).getTime()
  if (isNaN(expiresTime)) {
    throw new Error(`Decoded payload has invalid expiresAt: ${parsed.expiresAt}`)
  }

  if (Date.now() > expiresTime) {
    throw new Error(`Invitation expired on ${new Date(expiresTime).toISOString()}`)
  }

  if (parsed.network !== undefined) validateNetwork(parsed.network)
  if (parsed.programId !== undefined) validateSolanaAddress(parsed.programId, 'payload.programId')
  if (parsed.genesisHash !== undefined && (typeof parsed.genesisHash !== 'string' || !parsed.genesisHash)) throw new Error('Invalid invitation cluster identifier.')
  if (parsed.admissionMode !== 'Open' && parsed.admissionMode !== 'InviteVouched') throw new Error('Invalid invitation admission mode.')
  return parsed as InvitationPayload
}

/**
 * Generates the sharable link for an invitation token.
 */
export function generateShareUrl(token: string, baseUrl?: string, network?: SolanaNetwork): string {
  if (!token || typeof token !== 'string') {
    throw new Error('Invitation token must be a non-empty string')
  }
  let origin = baseUrl
  if (!origin) {
    if (typeof window !== 'undefined' && window.location?.origin) {
      origin = window.location.origin
    } else {
      origin = 'http://localhost:5173'
    }
  }
  const dev = network === 'localnet' || network === 'devnet' ? '&dev=true' : ''
  return `${origin.replace(/\/$/, '')}/?invite=${encodeURIComponent(token)}${dev}`
}

/**
 * Generates a structured email/message template for inviting candidates.
 */
export function generateInvitationEmailMessage(params: {
  poolName: string
  poolAddress: string
  inviterAddress: string
  inviterName?: string
  candidateName?: string
  shareUrl: string
  admissionMode: AdmissionMode
  memberObligationAmount?: string
  cycleDurationDays?: number
  note?: string
}): string {
  validateSolanaAddress(params.poolAddress, 'poolAddress')
  validateSolanaAddress(params.inviterAddress, 'inviterAddress')
  if (!params.poolName) throw new Error('Missing poolName for invitation message')
  if (!params.shareUrl) throw new Error('Missing shareUrl for invitation message')

  const inviterDesc = params.inviterName ? `${params.inviterName} (${params.inviterAddress})` : params.inviterAddress
  const admissionDesc = params.admissionMode === 'InviteVouched'
    ? 'Invite & Vouched by Community'
    : 'Open Admission'

  const greeting = params.candidateName ? `Hello ${params.candidateName}!` : 'Hello!'

  return `Subject: You're invited to join ${params.poolName} on ComFi!

${greeting}

You have been invited to join the community financial pool "${params.poolName}" on ComFi.

Pool Details:
• Pool Name: ${params.poolName}
• Pool Address: ${params.poolAddress}
• Invited by: ${inviterDesc}
• Admission Mode: ${admissionDesc}
${params.memberObligationAmount ? `• Member Obligation: ${params.memberObligationAmount} per cycle\n` : ''}${params.cycleDurationDays ? `• Cycle Duration: ${params.cycleDurationDays} days\n` : ''}${params.note ? `• Note from inviter: "${params.note}"\n` : ''}
To accept this invitation and connect your Solana wallet, open the link below:
${params.shareUrl}

${params.admissionMode === 'Open' ? 'After submitting your wallet, open the pool to join with your wallet.' : 'After you submit your address, the inviter’s connected wallet can sign an AdmitMember governance proposal for community approval.'}

Welcome to ComFi!`
}

/**
 * Creates a new invitation record, generates its payload, share URL, and email message.
 */
export function createInvitation(params: {
  poolAddress: string
  poolName: string
  inviterAddress: string
  network?: SolanaNetwork
  programId?: string
  genesisHash?: string
  inviterName?: string
  candidateName?: string
  admissionMode?: AdmissionMode
  expiresInDays?: number
  note?: string
  baseUrl?: string
  memberObligationAmount?: string
  cycleDurationDays?: number
}): InvitationRecord {
  const poolAddress = validateSolanaAddress(params.poolAddress, 'poolAddress')
  const inviterAddress = validateSolanaAddress(params.inviterAddress, 'inviterAddress')
  if (!params.poolName || params.poolName.trim().length === 0) {
    throw new Error('poolName must be a non-empty string')
  }

  const expiresInDays = params.expiresInDays ?? 7
  if (!Number.isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > 31) {
    throw new Error(`expiresInDays must be a positive number up to 31, got: ${expiresInDays}`)
  }

  const now = new Date()
  const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000).toISOString()
  const inviteId = `inv_${crypto.randomUUID()}`
  const admissionMode = params.admissionMode ?? 'InviteVouched'

  const payload: InvitationPayload = {
    inviteId,
    network: params.network,
    programId: params.programId,
    genesisHash: params.genesisHash,
    poolAddress,
    poolName: params.poolName.trim(),
    inviterAddress,
    inviterName: params.inviterName?.trim(),
    admissionMode,
    memberObligationAmount: params.memberObligationAmount,
    cycleDurationDays: params.cycleDurationDays,
    createdAt: now.toISOString(),
    expiresAt,
    note: params.note?.trim(),
  }

  const token = encodeInvitationPayload(payload)
  const shareUrl = generateShareUrl(token, params.baseUrl, params.network)
  const emailMessage = generateInvitationEmailMessage({
    poolName: payload.poolName,
    poolAddress,
    inviterAddress,
    inviterName: payload.inviterName,
    candidateName: params.candidateName?.trim(),
    shareUrl,
    admissionMode,
    memberObligationAmount: payload.memberObligationAmount,
    cycleDurationDays: payload.cycleDurationDays,
    note: payload.note,
  })

  const record: InvitationRecord = {
    ...payload,
    candidateName: params.candidateName?.trim(),
    status: 'pending_submission',
    shareUrl,
    emailMessage,
  }

  return record
}

export function saveInvitation(record: InvitationRecord): void {
  saveInvitations({ ...loadInvitations(), [record.inviteId]: record })
}

function tokenFromLink(link: string) {
  return new URL(link).searchParams.get('invite')
}

async function relayRequest<T>(action: string, token: string | null, data: Record<string, string | undefined> = {}): Promise<T> {
  if (!token) throw new Error('Missing invitation token.')
  const response = await fetch('/api/invitations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, token, ...data }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Invitation service is unavailable.')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? 'Invitation service could not complete the request.')
  return result as T
}

export async function registerInvitation(record: InvitationRecord): Promise<InvitationRecord> {
  if (!record.programId || !record.network || !record.genesisHash) throw new Error('A pool network is required for invitations.')
  const ownerKey = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  await relayRequest('register', tokenFromLink(record.shareUrl), { ownerKey })
  const saved = { ...record, ownerKey }
  saveInvitation(saved)
  return saved
}

type RelayStatus = {
  candidateWallet: string | null
  candidateName: string | null
  submittedAt: string | null
  revoked: boolean
  expired: boolean
}

export function readInvitation(record: InvitationRecord) {
  if (!record.ownerKey) throw new Error('Regenerate this invitation to enable recipient submissions.')
  return relayRequest<RelayStatus>('status', tokenFromLink(record.shareUrl), { ownerKey: record.ownerKey })
}

export async function submitRecipientWallet(token: string, wallet: string, candidateName?: string) {
  const payload = decodeInvitationPayload(token)
  const candidateWallet = validateSolanaAddress(wallet, 'candidateWallet')
  if (payload.inviterAddress === candidateWallet) throw new Error('Candidate wallet cannot be identical to the inviter address.')
  if (!payload.network || !payload.programId) throw new Error('This invitation predates wallet submissions. Ask the inviter for a new link.')
  return relayRequest<{ candidateWallet: string }>('submit', token, { candidateWallet, candidateName })
}

export async function revokeInvitation(record: InvitationRecord) {
  if (!record.ownerKey) throw new Error('This invitation is already inactive.')
  await relayRequest('revoke', tokenFromLink(record.shareUrl), { ownerKey: record.ownerKey })
  saveInvitation({ ...record, status: 'revoked' })
}
