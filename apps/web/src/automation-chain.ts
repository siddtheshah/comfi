import { Buffer } from 'buffer'
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js'
import { type AutomationDraft } from './automation-deployers.ts'
import { toBase58 } from './solana.ts'

const manifestTag = Buffer.from([185, 162, 202, 251, 183, 40, 79, 138])
const attachmentTag = Buffer.from([247, 135, 49, 127, 179, 18, 185, 59])
const publishTag = Buffer.from([181, 111, 135, 222, 170, 181, 139, 117])
export type AutomationManifest = {
  address: string
  listed: boolean
  publisher: string
  typeId: string
  title: string
  description: string
  configJson: string
}

function signedManifestBytes(draft: AutomationDraft, listed: boolean) {
  const strings = [draft.typeId, draft.title, draft.description, JSON.stringify(draft.config)]
  return Buffer.concat([Buffer.from([Number(listed)]), ...strings.map((text, i) => {
    const content = Buffer.from(text, 'utf8')
    if (!content.length || content.length > [64, 80, 160, 384][i]) throw new Error('Automation manifest exceeds its on-chain field limits.')
    const length = Buffer.alloc(4)
    length.writeUInt32LE(content.length, 0)
    return Buffer.concat([length, content])
  })])
}

export async function prepareAutomationPublication(program: PublicKey, publisher: PublicKey, draft: AutomationDraft, listed: boolean) {
  const payload = signedManifestBytes(draft, listed)
  const seed = Buffer.from(await crypto.subtle.digest('SHA-256', Uint8Array.from(payload)))
  const [address] = PublicKey.findProgramAddressSync([Buffer.from('automation'), publisher.toBuffer(), seed], program)
  return {
    address,
    instruction: new TransactionInstruction({
      programId: program,
      keys: [
        { pubkey: publisher, isSigner: true, isWritable: true },
        { pubkey: address, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([publishTag, seed, payload]),
    }),
    matches(manifest: AutomationManifest) {
      return manifest.address === address.toBase58() && manifest.publisher === publisher.toBase58() &&
        manifest.listed === listed && manifest.typeId === draft.typeId && manifest.title === draft.title &&
        manifest.description === draft.description && manifest.configJson === JSON.stringify(draft.config)
    },
  }
}

export function decodeAutomationManifest(address: string, data: Buffer): AutomationManifest {
  new PublicKey(address)
  if (data.length < 41 || !manifestTag.every((byte, index) => data[index] === byte) || data[8] > 1) throw new Error('Invalid automation manifest account.')
  let offset = 41
  const read = (max: number) => {
    if (offset + 4 > data.length) throw new Error('Truncated automation manifest.')
    const length = data.readUInt32LE(offset)
    offset += 4
    if (!length || length > max || offset + length > data.length) throw new Error('Invalid automation manifest field length.')
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(offset, offset + length))
    offset += length
    return value
  }
  return {
    address, listed: data[8] === 1, publisher: new PublicKey(data.subarray(9, 41)).toBase58(),
    typeId: read(64), title: read(80), description: read(160), configJson: read(384),
  }
}

export async function fetchAutomationManifest(connection: Connection, program: PublicKey, address: PublicKey) {
  const account = await connection.getAccountInfo(address, 'confirmed')
  if (!account) return null
  if (!account.owner.equals(program)) throw new Error('Automation manifest belongs to another program.')
  return decodeAutomationManifest(address.toBase58(), account.data)
}

export async function fetchPublishedAutomations(connection: Connection, program: PublicKey) {
  const accounts = await connection.getProgramAccounts(program, {
    commitment: 'confirmed',
    filters: [{ memcmp: { offset: 0, bytes: toBase58(Buffer.concat([manifestTag, Buffer.from([1])])) } }],
  })
  return accounts.map(({ pubkey, account }) => decodeAutomationManifest(pubkey.toBase58(), account.data))
}

export function searchAutomations(items: readonly AutomationManifest[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return items.filter(item => item.listed && terms.every(term =>
    [item.title, item.description, item.typeId, item.publisher, item.address].some(field => field.toLowerCase().includes(term))))
    .sort((a, b) => a.title.localeCompare(b.title) || a.address.localeCompare(b.address))
}

export async function fetchAutomationAttachments(connection: Connection, program: PublicKey, pool: PublicKey) {
  const accounts = await connection.getProgramAccounts(program, {
    commitment: 'confirmed',
    filters: [{ memcmp: { offset: 0, bytes: toBase58(Buffer.concat([attachmentTag, pool.toBuffer()])) } }],
  })
  return accounts.map(({ account }) => {
    if (account.data.length !== 104) throw new Error('Invalid automation attachment account.')
    return new PublicKey(account.data.subarray(40, 72)).toBase58()
  })
}

export async function authorAutomation(typeId: string, prompt: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch('/api/automations/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ typeId, prompt }),
    signal,
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('AI authoring service is unavailable.')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? 'AI authoring failed.')
  return result.draft
}
