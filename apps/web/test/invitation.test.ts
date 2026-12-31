import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearInvitations,
  createInvitation,
  decodeInvitationPayload,
  encodeInvitationPayload,
  generateInvitationEmailMessage,
  generateShareUrl,
  getInvitationsForPool,
  submitRecipientWallet,
  saveInvitation,
  registerInvitation,
  readInvitation,
  revokeInvitation,
  validateSolanaAddress,
} from '../src/invitation-engine.ts'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInvitationRelay } from '../server/invitation-relay.mjs'
import { invitationGovernance } from '../src/invitation-governance.ts'
import { decodePoolAccountData } from '../src/solana.ts'
import { decodeProposal, decodeVotingMember } from '../src/governance.ts'
import { memberAddress, memberBytes, programId, proposalAddress, proposalBytes } from './fixtures/governance.ts'
import { poolBytes } from './fixtures/pool.ts'
import type { InvitationPayload } from '../src/invitation-types.ts'

const VALID_POOL_ADDR = 'H3hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M'
const VALID_INVITER_ADDR = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const VALID_CANDIDATE_ADDR = 'BVVfYV2AD4KsGWTF3zge1wfH9sb54he1M83UBWazwrNX'

test('validateSolanaAddress accepts valid Solana Base58 public keys', () => {
  const result1 = validateSolanaAddress(VALID_POOL_ADDR, 'poolAddress')
  assert.equal(result1, VALID_POOL_ADDR)

  const result2 = validateSolanaAddress(VALID_INVITER_ADDR, 'inviterAddress')
  assert.equal(result2, VALID_INVITER_ADDR)
})

test('validateSolanaAddress escalates on empty, missing, or invalid types without evasion', () => {
  assert.throws(
    () => validateSolanaAddress('', 'poolAddress'),
    { message: /Missing or empty poolAddress/ }
  )
  assert.throws(
    () => validateSolanaAddress(null, 'poolAddress'),
    { message: /Missing or empty poolAddress/ }
  )
  assert.throws(
    () => validateSolanaAddress(undefined, 'poolAddress'),
    { message: /Missing or empty poolAddress/ }
  )
})

test('validateSolanaAddress escalates on invalid Base58 characters or illegal lengths', () => {
  // Contains '0' (illegal Base58 character)
  assert.throws(
    () => validateSolanaAddress('03hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M', 'poolAddress'),
    { message: /Invalid poolAddress/ }
  )
  // Contains 'I' (illegal Base58 character)
  assert.throws(
    () => validateSolanaAddress('I3hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M', 'poolAddress'),
    { message: /Invalid poolAddress/ }
  )
  // Too short
  assert.throws(
    () => validateSolanaAddress('ShortKey123', 'candidateWallet'),
    { message: /Invalid candidateWallet/ }
  )
})

test('encodeInvitationPayload and decodeInvitationPayload correctly round-trip valid payloads', () => {
  const payload: InvitationPayload = {
    inviteId: 'inv_test_100',
    poolAddress: VALID_POOL_ADDR,
    poolName: 'Community Mutual Aid',
    inviterAddress: VALID_INVITER_ADDR,
    inviterName: 'Jordan R.',
    admissionMode: 'InviteVouched',
    memberObligationAmount: '$25.00',
    cycleDurationDays: 30,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
    note: 'Welcome to our circle!',
  }

  const token = encodeInvitationPayload(payload)
  assert.equal(typeof token, 'string')
  assert.ok(token.length > 20)

  const decoded = decodeInvitationPayload(token)
  assert.equal(decoded.inviteId, payload.inviteId)
  assert.equal(decoded.poolAddress, payload.poolAddress)
  assert.equal(decoded.poolName, payload.poolName)
  assert.equal(decoded.inviterAddress, payload.inviterAddress)
  assert.equal(decoded.inviterName, payload.inviterName)
  assert.equal(decoded.admissionMode, 'InviteVouched')
  assert.equal(decoded.memberObligationAmount, '$25.00')
  assert.equal(decoded.note, 'Welcome to our circle!')
})

test('encodeInvitationPayload escalates on missing or invalid required payload fields', () => {
  assert.throws(
    () => encodeInvitationPayload(null as any),
    { message: /Missing invitation payload/ }
  )
  assert.throws(
    () => encodeInvitationPayload({
      inviteId: '',
      poolAddress: VALID_POOL_ADDR,
      poolName: 'Pool',
      inviterAddress: VALID_INVITER_ADDR,
      admissionMode: 'InviteVouched',
      createdAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
    }),
    { message: /inviteId must be a non-empty string/ }
  )
  assert.throws(
    () => encodeInvitationPayload({
      inviteId: 'inv_1',
      poolAddress: 'invalid-pool',
      poolName: 'Pool',
      inviterAddress: VALID_INVITER_ADDR,
      admissionMode: 'InviteVouched',
      createdAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
    }),
    { message: /Invalid payload.poolAddress/ }
  )
})

test('decodeInvitationPayload escalates on empty token or expired invitation', () => {
  assert.throws(
    () => decodeInvitationPayload(''),
    { message: /token must be a non-empty string/ }
  )

  const expiredPayload: InvitationPayload = {
    inviteId: 'inv_expired',
    poolAddress: VALID_POOL_ADDR,
    poolName: 'Old Pool',
    inviterAddress: VALID_INVITER_ADDR,
    admissionMode: 'InviteVouched',
    createdAt: new Date(Date.now() - 14 * 86400 * 1000).toISOString(),
    expiresAt: new Date(Date.now() - 7 * 86400 * 1000).toISOString(),
  }
  const expiredToken = encodeInvitationPayload(expiredPayload)

  assert.throws(
    () => decodeInvitationPayload(expiredToken),
    { message: /Invitation expired/ }
  )
})

test('generateShareUrl creates a clean URL and escalates on empty token', () => {
  assert.throws(
    () => generateShareUrl(''),
    { message: /Invitation token must be a non-empty string/ }
  )

  const url = generateShareUrl('token123', 'http://127.0.0.1:5173')
  for (const network of ['localnet', 'devnet', 'mainnet'] as const) {
    const share = new URL(generateShareUrl('a+b', 'http://127.0.0.1:5173', network))
    assert.equal(share.searchParams.get('invite'), 'a+b')
    assert.equal(share.searchParams.get('dev'), network === 'mainnet' ? null : 'true')
  }
  assert.equal(url, 'http://127.0.0.1:5173/?invite=token123')
})

test('generateInvitationEmailMessage formats email correctly and escalates on missing fields', () => {
  assert.throws(
    () => generateInvitationEmailMessage({
      poolName: '',
      poolAddress: VALID_POOL_ADDR,
      inviterAddress: VALID_INVITER_ADDR,
      shareUrl: 'http://test/?invite=xyz',
      admissionMode: 'InviteVouched',
    }),
    { message: /Missing poolName/ }
  )

  const message = generateInvitationEmailMessage({
    poolName: 'Mutual Aid Fund',
    poolAddress: VALID_POOL_ADDR,
    inviterAddress: VALID_INVITER_ADDR,
    inviterName: 'Alice',
    shareUrl: 'http://localhost:5173/?invite=abc',
    admissionMode: 'InviteVouched',
    memberObligationAmount: '$50.00',
    cycleDurationDays: 14,
    note: 'Glad to have you join!',
  })

  assert.ok(message.includes("You're invited to join Mutual Aid Fund"))
  assert.ok(message.includes(VALID_POOL_ADDR))
  assert.ok(message.includes('Alice'))
  assert.ok(message.includes('http://localhost:5173/?invite=abc'))
  assert.ok(message.includes('AdmitMember governance proposal'))
})

test('createInvitation generates complete record and persists in storage', () => {
  clearInvitations()

  const record = createInvitation({
    poolAddress: VALID_POOL_ADDR,
    poolName: 'Tech Co-op Fund',
    inviterAddress: VALID_INVITER_ADDR,
    inviterName: 'Creator',
    admissionMode: 'InviteVouched',
    expiresInDays: 7,
    memberObligationAmount: '$10.00',
    cycleDurationDays: 30,
    baseUrl: 'http://localhost:5173',
  })

  assert.ok(record.inviteId.startsWith('inv_'))
  assert.equal(record.status, 'pending_submission')
  assert.equal(record.poolAddress, VALID_POOL_ADDR)
  assert.equal(record.inviterAddress, VALID_INVITER_ADDR)
  assert.ok(record.shareUrl.includes('?invite='))
  assert.ok(record.emailMessage.includes('Tech Co-op Fund'))

  saveInvitation(record)
  const poolInvites = getInvitationsForPool(VALID_POOL_ADDR)
  assert.equal(poolInvites.length, 1)
  assert.equal(poolInvites[0].inviteId, record.inviteId)
})

test('createInvitation escalates on invalid arguments', () => {
  assert.throws(
    () => createInvitation({
      poolAddress: '',
      poolName: 'Valid Name',
      inviterAddress: VALID_INVITER_ADDR,
    }),
    { message: /Missing or empty poolAddress/ }
  )

  assert.throws(
    () => createInvitation({
      poolAddress: VALID_POOL_ADDR,
      poolName: '',
      inviterAddress: VALID_INVITER_ADDR,
    }),
    { message: /poolName must be a non-empty string/ }
  )

  assert.throws(
    () => createInvitation({
      poolAddress: VALID_POOL_ADDR,
      poolName: 'Pool',
      inviterAddress: VALID_INVITER_ADDR,
      expiresInDays: 0,
    }),
    { message: /expiresInDays must be a positive number/ }
  )
})

test('recipient validation rejects malformed and legacy links and an identical wallet', async () => {
  const input = { poolAddress: VALID_POOL_ADDR, poolName: 'Pool', inviterAddress: VALID_INVITER_ADDR }
  const invite = createInvitation({ ...input, network: 'localnet', programId })
  const token = new URL(invite.shareUrl).searchParams.get('invite')!
  await assert.rejects(submitRecipientWallet('', VALID_CANDIDATE_ADDR), /Invitation token must be a non-empty string/)
  await assert.rejects(submitRecipientWallet(token, 'z'.repeat(44)), /Invalid candidateWallet/)
  await assert.rejects(submitRecipientWallet(token, VALID_INVITER_ADDR), /Candidate wallet cannot be identical/)
  const oldToken = new URL(createInvitation(input).shareUrl).searchParams.get('invite')!
  await assert.rejects(submitRecipientWallet(oldToken, VALID_CANDIDATE_ADDR), /Ask the inviter for a new link/)
})

test('relay clients reject untracked invitations and missing cluster information', async () => {
  const record = createInvitation({ poolAddress: VALID_POOL_ADDR, poolName: 'Pool', inviterAddress: VALID_INVITER_ADDR })
  await assert.rejects(registerInvitation(record), /A pool network is required/)
  assert.throws(() => readInvitation(record), /Regenerate this invitation/)
  await assert.rejects(revokeInvitation(record), /This invitation is already inactive/)
})

test('relay carries a one-time recipient submission across sessions and restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'comfi-invites-'))
  const filename = join(directory, 'relay.sqlite')
  let relay = createInvitationRelay(filename)
  const server = createServer((request, response) => void relay.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const send = (data: object) => fetch(`http://127.0.0.1:${address.port}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  const newToken = () => {
    const invite = createInvitation({
      poolAddress: VALID_POOL_ADDR, poolName: 'Pool', inviterAddress: VALID_INVITER_ADDR, network: 'localnet', programId,
    })
    return new URL(invite.shareUrl).searchParams.get('invite')
  }

  try {
    const token = newToken()
    const ownerKey = 'a'.repeat(64)
    assert.equal((await send({ action: 'status', token, ownerKey })).status, 404)
    assert.match((await (await send({ action: 'register', token })).json()).error, /Invalid invitation owner key/)
    assert.equal((await send({ action: 'register', token, ownerKey })).status, 201)
    assert.equal((await send({ action: 'register', token, ownerKey: 'b'.repeat(64) })).status, 409)
    assert.equal((await send({ action: 'submit', token, candidateWallet: VALID_INVITER_ADDR })).status, 400)
    assert.equal((await send({ action: 'submit', token, candidateWallet: 'z'.repeat(44) })).status, 400)
    assert.equal((await send({ action: 'submit', token, candidateWallet: VALID_CANDIDATE_ADDR, candidateName: 'Maya' })).status, 200)
    assert.equal((await send({ action: 'submit', token, candidateWallet: VALID_CANDIDATE_ADDR })).status, 200)
    assert.equal((await send({ action: 'submit', token, candidateWallet: VALID_POOL_ADDR })).status, 409)
    assert.equal((await send({ action: 'status', token })).status, 404)
    assert.equal((await send({ action: 'revoke', token, ownerKey })).status, 409)

    relay.close()
    relay = createInvitationRelay(filename)
    const result = await (await send({ action: 'status', token, ownerKey })).json()
    assert.equal(result.candidateWallet, VALID_CANDIDATE_ADDR)
    assert.equal(result.candidateName, 'Maya')
    assert.ok(result.submittedAt)

    const revoked = newToken()
    assert.equal((await send({ action: 'register', token: revoked, ownerKey })).status, 201)
    assert.equal((await send({ action: 'revoke', token: revoked, ownerKey })).status, 200)
    assert.equal((await send({ action: 'submit', token: revoked, candidateWallet: VALID_CANDIDATE_ADDR })).status, 410)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    relay.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('tracking matches only the inviter’s Member PDA and the exact on-chain AdmitMember action', () => {
  const record = {
    ...createInvitation({ poolAddress: VALID_POOL_ADDR, poolName: 'Pool', inviterAddress: VALID_INVITER_ADDR }),
    candidateWallet: VALID_CANDIDATE_ADDR,
  }
  const pool = { ...decodePoolAccountData(VALID_POOL_ADDR, poolBytes({ locked: false })), currentCycle: 11n, vaultBalanceAtomic: '0', balanceUsdc: '$0.00' }
  const proposal = decodeProposal(proposalAddress, proposalBytes(5, 2))
  const admittedAction = { kind: 'AdmitMember' as const, candidateWallet: VALID_CANDIDATE_ADDR, vouchedBy: VALID_INVITER_ADDR }
  const inviter = decodeVotingMember(memberAddress, memberBytes(), 9n)
  const snapshot = { pool, now: 1_790_000_000n, proposals: [proposal], members: [inviter], withdrawals: [], receipts: [] }
  assert.throws(() => invitationGovernance({ ...record, poolAddress: VALID_CANDIDATE_ADDR }, snapshot), /Invitation belongs to another pool/)
  assert.equal(invitationGovernance(record, snapshot).status, 'wallet_submitted')
  assert.equal(invitationGovernance(record, { ...snapshot, proposals: [{ ...proposal, proposer: VALID_INVITER_ADDR, action: admittedAction }] }).status, 'wallet_submitted')
  const matching = { ...proposal, action: admittedAction }
  const waiting = invitationGovernance(record, { ...snapshot, proposals: [matching], now: matching.executableAfter - 1n })
  assert.equal(waiting.status, 'proposal_waiting')
  assert.match(waiting.executionBlocker!, /execution delay/)
  const full = invitationGovernance(record, { ...snapshot, pool: { ...pool, memberCount: pool.memberCap }, proposals: [matching] })
  assert.match(full.executionBlocker!, /member capacity/)
  const incomplete = invitationGovernance(record, { ...snapshot, proposals: [{ ...matching, id: 1n }] })
  assert.equal(incomplete.status, 'proposal_waiting')
  assert.equal(incomplete.executionBlocker, 'Incomplete earlier proposal history. Wait for rollover.')
  assert.equal(invitationGovernance(record, { ...snapshot, proposals: [matching] }).status, 'proposal_executable')
  assert.equal(invitationGovernance(record, { ...snapshot, proposals: [{ ...matching, state: 'Executed' }] }).status, 'admitted')
  assert.equal(invitationGovernance({ ...record, proposalAddress }, { ...snapshot, proposals: [{ ...matching, state: 'Rejected' }] }).status, 'proposal_rejected')
  assert.equal(invitationGovernance({ ...record, admissionMode: 'Open' }, { ...snapshot, members: [...snapshot.members, { ...inviter, wallet: VALID_CANDIDATE_ADDR }] }).status, 'admitted')
})
