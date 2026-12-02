import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { PublicKey, SystemProgram } from '@solana/web3.js'

export const invitationPath = '/api/invitations'
const digest = value => createHash('sha256').update(value).digest('hex')

export function createInvitationRelay(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filename)
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS invitations (
      token TEXT PRIMARY KEY, owner TEXT NOT NULL, inviter TEXT NOT NULL, expires INTEGER NOT NULL,
      wallet TEXT, name TEXT, submitted TEXT, revoked INTEGER NOT NULL DEFAULT 0
    );`)
  const lookup = db.prepare('SELECT * FROM invitations WHERE token = ?')
  const register = db.prepare('INSERT OR IGNORE INTO invitations(token, owner, inviter, expires) VALUES (?, ?, ?, ?)')
  const submit = db.prepare('UPDATE invitations SET wallet = ?, name = ?, submitted = ? WHERE token = ? AND revoked = 0 AND wallet IS NULL AND expires >= ?')
  const revoke = db.prepare('UPDATE invitations SET revoked = 1 WHERE token = ? AND wallet IS NULL')
  const result = row => ({
    candidateWallet: row.wallet, candidateName: row.name, submittedAt: row.submitted,
    revoked: Boolean(row.revoked), expired: !row.wallet && row.expires < Date.now(),
  })

  async function handle(request, response) {
    response.setHeader('Content-Type', 'application/json')
    response.setHeader('Cache-Control', 'no-store')
    const reply = (status, data) => {
      response.statusCode = status
      response.end(JSON.stringify(data))
    }
    if (request.method !== 'POST') return reply(405, { error: 'Use POST for invitation requests.' })
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) return reply(415, { error: 'Expected JSON.' })
    request.setEncoding('utf8')
    let body = ''
    // Drain oversized requests without buffering them.
    for await (const chunk of request) {
      if (body.length <= 12_000) body += chunk
    }
    if (body.length > 12_000) return reply(413, { error: 'Invitation request is too large.' })
    return processRequest(body, reply)
  }

  function processRequest(body, reply) {
    let input
    try {
      input = JSON.parse(body)
    } catch {
      return reply(400, { error: 'Invalid invitation request JSON.' })
    }
    const { action, token, ownerKey, candidateWallet, candidateName } = input ?? {}
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,10000}$/.test(token)) return reply(400, { error: 'Invalid invitation token.' })
    const hash = digest(token)
    const owner = typeof ownerKey === 'string' && /^[0-9a-f]{64}$/.test(ownerKey) ? digest(ownerKey) : null
    if (action === 'register') {
      if (!owner) return reply(400, { error: 'Invalid invitation owner key.' })
      let payload
      try {
        payload = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
        new PublicKey(payload.poolAddress)
        new PublicKey(payload.inviterAddress)
      } catch {
        return reply(400, { error: 'Invalid invitation payload.' })
      }
      const now = Date.now()
      const expiry = Date.parse(payload.expiresAt)
      if (!/^inv_[0-9a-f-]{36}$/.test(payload.inviteId) || !Number.isFinite(expiry) || expiry <= now || expiry - now > 31 * 86400000) {
        return reply(400, { error: 'Invalid invitation ID or expiration.' })
      }
      register.run(hash, owner, payload.inviterAddress, expiry)
      if (lookup.get(hash).owner !== owner) return reply(409, { error: 'Invitation already registered.' })
      return reply(201, { registered: true })
    }
    if (!['status', 'submit', 'revoke'].includes(action)) return reply(400, { error: 'Invalid invitation action.' })
    const row = lookup.get(hash)
    if (!row || (action !== 'submit' && (!owner || owner !== row.owner))) return reply(404, { error: 'Invitation is unavailable.' })
    if (action === 'status') return reply(200, result(row))
    if (action === 'revoke') {
      if (!revoke.run(hash).changes) return reply(409, { error: 'A submitted invitation cannot be revoked.' })
      return reply(200, result(lookup.get(hash)))
    }

    let wallet
    try {
      if (typeof candidateWallet !== 'string') throw new Error('Missing candidate wallet')
      wallet = new PublicKey(candidateWallet).toBase58()
    } catch {
      return reply(400, { error: 'Invalid candidate wallet.' })
    }
    if (wallet === row.inviter || wallet === SystemProgram.programId.toBase58()) return reply(400, { error: 'Choose a nonzero wallet different from the inviter.' })
    if (candidateName !== undefined && (typeof candidateName !== 'string' || candidateName.length > 100)) return reply(400, { error: 'Candidate name must be at most 100 characters.' })
    const now = Date.now()
    submit.run(wallet, candidateName?.trim() || null, new Date(now).toISOString(), hash, now)
    const current = lookup.get(hash)
    if (current.revoked) return reply(410, { error: 'This invitation was revoked.' })
    if (current.wallet === wallet) return reply(200, { candidateWallet: wallet })
    if (current.wallet) return reply(409, { error: 'A wallet was already submitted for this invitation.' })
    return reply(410, { error: 'This invitation expired.' })
  }

  return {
    close: () => db.close(),
    handle(request, response) {
      return handle(request, response).catch(error => {
        console.error('Invitation relay request failed', error)
        response.statusCode = 500
        response.end(JSON.stringify({ error: 'Invitation service could not complete the request.' }))
      })
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const filename = process.env.COMFI_INVITATION_DB
  if (!filename) throw new Error('Set COMFI_INVITATION_DB to a persistent SQLite file path.')
  const relay = createInvitationRelay(filename)
  createServer((request, response) => {
    if (request.url === invitationPath) return void relay.handle(request, response)
    response.writeHead(404).end()
  }).listen(Number(process.env.COMFI_INVITATION_PORT ?? 8787), '127.0.0.1')
}
