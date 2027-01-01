import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { PublicKey } from '@solana/web3.js'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { prepareClosureClaims, reconcileClosureJournal } from '../../shared/closure-claims.ts'
import { publishedMembers } from '../../shared/member-images.ts'
import {
  decodeBudget, decodeClosureBallot, decodeClosureVote, decodeControl, decodeExecutionReceipt,
  decodeLiability, decodeRolloverProgress, decodeWithdrawal,
} from '../../../extensions/comfi-mcp/src/rollover.ts'

const load = (name: string) => JSON.parse(readFileSync(new URL('../../../fixtures/adr11/' + name, import.meta.url), 'utf8'))
const idl = load('comfi.json')
const records = load('accounts.json')
const program = new anchor.Program(idl, { connection: {} })
const pool = records.Pool[0].address
const bytes = (name: string, i = 0) => Buffer.from(records[name][i].data, 'base64')
const anchorRead = (name: string, i = 0) => program.coder.accounts.decode(name[0].toLowerCase() + name.slice(1), bytes(name, i))

function field(value: any) {
  if (BN.isBN(value)) return BigInt(value.toString())
  if (value instanceof PublicKey) return value.toBase58()
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (value && typeof value === 'object') {
    const key = Object.keys(value)[0]
    return key[0].toUpperCase() + key.slice(1)
  }
  return value
}

test('localnet ballot, control, receipts and staged progress agree with the generated IDL', () => {
  for (const [name, decode] of Object.entries({
    Control: decodeControl, Budget: decodeBudget, ClosureBallot: decodeClosureBallot,
    ClosureVote: decodeClosureVote, ExecutionReceipt: decodeExecutionReceipt,
    Liability: decodeLiability, RolloverProgress: decodeRolloverProgress,
  })) {
    assert.ok(records[name].length > 0)
    for (let i = 0; i < records[name].length; i++) {
      const expected = anchorRead(name, i)
      const actual = decode(bytes(name, i), pool)
      for (const [key, value] of Object.entries(actual)) {
        // ExecutionReceipt stores the ordinal as u8, unlike Proposal's tagged enum.
        const tag = name === 'ExecutionReceipt' && (key === 'reason' ? 'ExecutionReason' : key === 'disposition' ? 'Disposition' : null)
        const raw = tag ? idl.types.find(t => t.name === tag).type.variants[expected[key]].name : field(expected[key])
        assert.deepEqual(value, raw, name + '.' + key)
      }
    }
    assert.throws(() => decode(bytes(name), records.Member[0].address), /another pool/)
    assert.throws(() => decode(bytes(name).subarray(0, 16), pool), /Truncated|size|length/)
  }
  const ballot = decodeClosureBallot(bytes('ClosureBallot'), pool)
  const account = anchorRead('Pool')
  assert.equal(ballot.deadline, field(account.ballot.winningDeadline))
  assert.equal(ballot.yes, 1n)
  assert.equal(ballot.rosterVersion, field(account.electorate.version))
  const progress = decodeRolloverProgress(bytes('RolloverProgress'), pool)
  assert.equal(progress.reservedRebate, 750_000n)
  assert.equal(progress.phase, 'Completion')
  const control = decodeControl(bytes('Control'), pool)
  assert.equal(control.rebateReserve, 0n)
  assert.equal(control.journalVerified, false)
  assert.equal(control.unmatchedReceipts, 0n)
  assert.equal(control.auditedTransition, 0n)
  const budget = decodeBudget(bytes('Budget'), pool)
  assert.equal(budget.decision, 'Accepted')
  let reserved = 0n
  for (const [i, request] of records.WithdrawalRequest.entries()) {
    const r = decodeWithdrawal(request.address, bytes('WithdrawalRequest', i))
    assert.equal(r.status, 'Outstanding')
    const liability = records.Liability.map((_: unknown, j: number) => decodeLiability(bytes('Liability', j), pool))
      .find(l => l.index === r.liabilityIndex)
    assert.equal(liability.request, r.address)
    assert.equal(liability.transition, budget.transition)
    assert.equal(liability.amount, r.amount)
    if (!liability.paid) reserved += liability.amount
  }
  assert.equal(reserved, 30_000_000n)
  assert.equal(reserved, control.outstanding)
  assert.equal(reserved, budget.reserved)
  assert.equal(reserved, field(account.withdrawalReserve))
})

test('published members select by cycle, verify identity and refuse legacy images', async () => {
  const owner = program.programId, pubkey = new PublicKey(records.Member[0].address)
  const account = { data: bytes('Member'), owner }
  const read = (cycle: number, data = account.data, key = pubkey, owner = program.programId) =>
    publishedMembers({ programId: program.programId, coder: program.coder,
      provider: { connection: { getProgramAccounts: async () => [{ pubkey: key, account: { data, owner } }] } },
    }, new PublicKey(pool), new BN(cycle))
  assert.equal((await read(3))[0].account.fundedCycle.toString(), '3')
  assert.equal((await read(4))[0].account.fundedCycle.toString(), '4')
  assert.equal((await read(9))[0].account.fundedCycle.toString(), '4')
  await assert.rejects(read(-1), /Invalid pool cycle/)
  await assert.rejects(read(3, account.data.subarray(0, 317)), /Member/)
  await assert.rejects(read(3, account.data, owner), /identity/)
  await assert.rejects(read(3, account.data, pubkey, pubkey), /owner/)
})

test('closure tally uses the fixed extension, canonical control and linked roster', async () => {
  const owner = program.programId
  const key = new PublicKey(pool)
  const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), key.toBuffer()], owner)
  const member = records.Member[0].address
  const data = bytes('Pool')
  const sealed = anchorRead('Control')
  sealed.owner = { closure: {} }
  sealed.journalVerified = true
  const verified = await program.coder.accounts.encode('control', sealed)
  const controlData = Buffer.alloc(512)
  verified.copy(controlData)
  const calls: string[][] = []
  const prepare = (data: Buffer) => prepareClosureClaims(
    { getAccountInfo: async address => ({ owner, data: address.equals(control) ? controlData : data, lamports: 1, executable: false }) },
    owner, key, anchorRead('Pool').vault, member, new Map([[member, null]]),
    async tx => calls.push(tx.instructions[0].keys.map(k => k.pubkey.toBase58())),
  )
  const rpc = (record: Buffer) => ({
    getAccountInfo: async (address: PublicKey) => ({ owner, data: address.equals(control) ? record : data, lamports: 1, executable: false }),
  })
  await assert.rejects(reconcileClosureJournal(rpc(controlData), owner, key, key, async () => assert.fail()), /Invalid closure pool or vault/)
  await assert.rejects(reconcileClosureJournal(rpc(bytes('Control')), owner, key, anchorRead('Pool').vault, async () => assert.fail()), /Closure does not own/)
  await assert.rejects(prepare(data.subarray(0, 665)), /Unsupported pool/)
  await prepare(data)
  assert.deepEqual(calls, [[pool, anchorRead('Pool').vault.toBase58(), control.toBase58(), member]])
  data[672] = 2
  await prepare(data)
  assert.equal(calls.length, 1)
  data[672] = 3
  await assert.rejects(prepare(data), /Invalid closure tally/)
})

test('reconciliation passes the payment-sensitive checkpoint and refuses a stalled cursor', async () => {
  const owner = program.programId
  const key = new PublicKey(pool)
  const vault = anchorRead('Pool').vault
  const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), key.toBuffer()], owner)
  const c = anchorRead('Control')
  c.owner = { closure: {} }
  c.auditedTransition = c.transition
  const journal = Buffer.alloc(512)
  const encoded = await program.coder.accounts.encode('control', c)
  encoded.copy(journal)
  const rpc = {
    getAccountInfo: async (address: PublicKey) => ({ owner, data: address.equals(control) ? journal : bytes('Pool'), lamports: 1, executable: false }),
  }
  const expected = await program.methods.reconcileClosure(c.batch).accountsStrict({ pool: key, control, vault }).instruction()
  let calls = 0
  await assert.rejects(reconcileClosureJournal(rpc, owner, key, vault, async tx => {
    calls++
    assert.deepEqual(tx.instructions[0].data, expected.data)
    assert.deepEqual(tx.instructions[0].keys.slice(0, 3), expected.keys)
    assert.equal(tx.instructions[0].keys.length, 5)
  }), /Closure journal did not advance/)
  assert.equal(calls, 1)
})

test('generated attempt instruction fits all twelve invocation roles with compute budget', async () => {
  const { ComputeBudgetProgram, Transaction, PACKET_DATA_SIZE } = anchor.web3
  const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
  const c = anchorRead('Control')
  const instruction = await program.methods.attemptAutomation({
    owner: c.owner, phase: { effects: {} }, transition: c.transition, batch: c.batch, cycle: c.endingCycle,
  }).accountsStrict({
    pool: key(2), control: key(3), progress: key(4), proposal: key(5), receipt: key(6), installation: key(7),
  }).remainingAccounts(Array.from({ length: 4 + 12 }, (_, i) => ({
    pubkey: key(i + 8), isSigner: false, isWritable: i >= 4,
  }))).instruction()
  assert.equal(instruction.data.length, 34)
  const tx = new Transaction({ feePayer: key(1), recentBlockhash: key(24).toBase58() })
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), instruction)
  const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length
  assert.ok(size <= PACKET_DATA_SIZE, String(size))
})
