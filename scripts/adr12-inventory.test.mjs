import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import { getAssociatedTokenAddressSync } from '@solana/spl-token'

const fixture = path => JSON.parse(readFileSync(new URL('../fixtures/' + path, import.meta.url), 'utf8'))
const manifest = fixture('devnet/public.json')
const inventory = fixture('adr12/devnet.json')
const program = new PublicKey(manifest.programId)
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, program)[0]
const key = (data, offset) => new PublicKey(data.subarray(offset, offset + 32)).toBase58()
const discriminator = name => createHash('sha256').update('account:' + name).digest('hex').slice(0, 16)

test('archived devnet has only known pre-enrollment accounts and no budget or reward vault', () => {
  const counts = { GlobalConfig: 1, Pool: 9, Member: 10, Proposal: 8, VoteReceipt: 8,
    SpenderCycle: 5, WithdrawalRequest: 5, SponsorQuoteReceipt: 4 }
  const types = new Map(Object.keys(counts).map(name => [discriminator(name), name]))
  const scanned = new Map()
  for (const [address, owner, tag] of inventory.accounts) {
    assert.equal(owner, manifest.programId)
    assert.ok(types.has(tag), 'Unexpected account at ' + address)
    assert.ok(!scanned.has(address))
    scanned.set(address, types.get(tag))
    counts[types.get(tag)]--
  }
  for (const remaining of Object.values(counts)) assert.equal(remaining, 0)

  const headers = new Map(inventory.headers)
  const loader = 'BPFLoaderUpgradeab1e11111111111111111111111'
  const header = (address, owner, size, executable = false) => {
    const row = headers.get(address)
    assert.equal(row.owner, owner)
    assert.equal(row.executable, executable)
    assert.equal(row.space, size)
    const data = Buffer.from(row.data, 'base64')
    assert.equal(data.length, Math.min(size, 146))
    if (owner === manifest.programId) {
      assert.equal(data.subarray(0, 8).toString('hex'), discriminator(scanned.get(address)))
    }
    return data
  }
  const deployed = header(manifest.programId, loader, 36, true)
  assert.equal(deployed.readUInt32LE(), 2)
  assert.equal(key(deployed, 4), manifest.programData)
  const version = header(manifest.programData, loader, manifest.programBinaryLengthBytes + 45)
  assert.equal(version.readUInt32LE(), 3)
  assert.equal(version.readBigUInt64LE(4), BigInt(manifest.programDeploySlot))
  assert.equal(version[12], 1)
  assert.equal(key(version, 13), manifest.upgradeAuthority)

  // Historical GlobalConfig includes the quote authority before the pause flag.
  assert.equal(pda(Buffer.from('global')).toBase58(), manifest.globalConfig)
  const global = header(manifest.globalConfig, manifest.programId, 146)
  assert.equal(key(global, 40), manifest.testMint)
  assert.equal(global.readBigUInt64LE(137), 9n)
  for (let id = 0; id < 9; id++) {
    const seed = Buffer.alloc(8)
    seed.writeBigUInt64LE(BigInt(id))
    const pool = pda(Buffer.from('pool'), seed)
    const data = header(pool.toBase58(), manifest.programId, 575)
    assert.equal(scanned.get(pool.toBase58()), 'Pool')
    assert.equal(key(data, 8), manifest.globalConfig)
    assert.equal(data.readBigUInt64LE(40), BigInt(id))
    const [record] = manifest.pools
    assert.equal(key(data, 48), record.creator)
    if (id === record.id) {
      assert.equal(pool.toBase58(), record.address)
      assert.equal(key(data, 80), record.vault)
    }
    const budget = pda(Buffer.from('enrollment'), pool.toBuffer())
    const vault = getAssociatedTokenAddressSync(new PublicKey(manifest.testMint), budget, true)
    // Missing evidence (undefined) must never count as an RPC null.
    assert.equal(headers.get(budget.toBase58()), null)
    assert.equal(headers.get(vault.toBase58()), null)
  }
})

test('ADR 11 local capture contains no enrollment accounts, including under other labels', () => {
  const rows = Object.values(fixture('adr11/accounts.json')).flat()
  assert.equal(fixture('adr11/comfi.json').address, manifest.programId)
  assert.equal(rows.length, 26)
  for (const { data } of rows) {
    const tag = Buffer.from(data, 'base64').subarray(0, 8).toString('hex')
    assert.notEqual(tag, discriminator('EnrollmentBudget'))
    assert.notEqual(tag, discriminator('SponsoredEnrollment'))
  }
})

test('release IDL retains the creator exit and ordinary admissions without reward commitments', () => {
  const idl = fixture('adr11/comfi.json')
  const instructions = new Set(idl.instructions.map(i => i.name))
  for (const name of ['cancel_enrollment', 'join_pool', 'execute_admit_member']) assert(instructions.has(name), name)
  for (const name of ['fund_enrollment', 'sponsored_join_pool']) assert(!instructions.has(name), name)
  assert(idl.accounts.some(a => a.name === 'EnrollmentBudget'))
  assert(![...idl.accounts, ...idl.types].some(a => a.name === 'SponsoredEnrollment'))
  assert(!idl.errors.some(e => e.code === 6064 || e.code === 6065))
  assert.equal(idl.errors.find(e => e.name === 'InvalidRolloverProposal').code, 6066)
})
