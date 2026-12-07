import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { AnchorProvider, BN, Program, Wallet } from '@coral-xyz/anchor'
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { fetchAutomationAttachments, fetchPublishedAutomations, prepareAutomationPublication } from '../apps/web/src/automation-chain.ts'
import { automationDeployers, sampleAutomations } from '../apps/web/src/automation-deployers.ts'
import { buildGovernanceTransaction, fetchGovernance } from '../apps/web/src/governance.ts'

const rpc = new URL(process.env.COMFI_LOCALNET_RPC ?? 'http://127.0.0.1:8899')
assert.ok(['127.0.0.1', 'localhost'].includes(rpc.hostname), 'Automation verification requires localnet.')
const fixture = resolve(process.env.COMFI_LOCALNET_STATE_DIR ?? '.localnet')
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const { pool: poolAddress, programId } = await readJson(process.env.COMFI_LOCALNET_STATE_DIR ? resolve(fixture, 'localnet.json') : 'localnet.json')
const creator = Keypair.fromSecretKey(Uint8Array.from(await readJson(resolve(fixture, 'creator.json'))))
const connection = new Connection(rpc.toString(), 'confirmed')
const pool = new PublicKey(poolAddress)
const programKey = new PublicKey(programId)
const provider = new AnchorProvider(connection, new Wallet(creator), { commitment: 'confirmed' })
const program = new Program(await readJson('target/idl/comfi.json'), provider)
assert.ok(program.programId.equals(programKey), 'Localnet fixture and IDL must select the same program.')
const [member] = PublicKey.findProgramAddressSync([Buffer.from('member'), pool.toBuffer(), creator.publicKey.toBuffer()], programKey)
const snapshot = () => fetchGovernance(connection, programId, poolAddress)
const build = (state, action) => buildGovernanceTransaction(programId, creator.publicKey.toBase58(), state, action)
const send = tx => provider.sendAndConfirm(tx)

const initial = await snapshot()
assert.ok(initial.pool.testingEnabled && initial.pool.currentCycle === 0n && initial.proposals.length === 0, 'Bootstrap a fresh cycle-zero testing pool.')
const [booking, receipt] = sampleAutomations.map(sample => automationDeployers.prepare({
  ...sample, title: `${sample.title} · Pool ${initial.pool.id}`,
}))
const published = await prepareAutomationPublication(programKey, creator.publicKey, booking, true)
const draft = await prepareAutomationPublication(programKey, creator.publicKey, receipt, false)
const malformed = await prepareAutomationPublication(programKey, creator.publicKey, {
  ...sampleAutomations[0], config: [],
}, true)
await assert.rejects(send(new Transaction().add(malformed.instruction)), /InvalidAutomationManifest/)
const create = (state, manifest) => build(state, { kind: 'create', action: { kind: 'AttachAutomation', manifest: manifest.toBase58() } })
const missing = Keypair.generate().publicKey
await assert.rejects(send(create(initial, missing)), /InvalidAutomationManifest|AccountDiscriminatorNotFound/)
const mismatched = await prepareAutomationPublication(programKey, creator.publicKey, automationDeployers.prepare({
  ...sampleAutomations[0], title: 'Changed booking',
}), true)
mismatched.instruction.data.set(published.instruction.data.subarray(8, 40), 8)
mismatched.instruction.keys[1].pubkey = published.address
await assert.rejects(send(new Transaction().add(mismatched.instruction)), /InvalidAutomationManifestSeed/)
await send(new Transaction().add(published.instruction))
await send(create(await snapshot(), published.address))
await send(create(await snapshot(), published.address))
await send(new Transaction().add(draft.instruction, ...create(await snapshot(), draft.address).instructions))

const catalog = await fetchPublishedAutomations(connection, programKey)
assert.ok(catalog.some(item => published.matches(item)))
assert.ok(!catalog.some(item => draft.matches(item)))
const attached = () => fetchAutomationAttachments(connection, programKey, pool)
assert.deepEqual(await attached(), [])

await program.methods.testRollCycle().accounts({ pool }).remainingAccounts([{ pubkey: member, isWritable: true, isSigner: false }]).rpc()
let current = await snapshot()
assert.equal(current.proposals.length, 3)
for (const proposal of current.proposals) {
  assert.equal(proposal.action.kind, 'AttachAutomation')
  await send(build(current, { kind: 'vote', proposal, approve: true }))
  await program.methods.testFinalizeProposal().accounts({ pool, proposal: new PublicKey(proposal.address) }).rpc()
}
current = await snapshot()
for (const proposal of current.proposals) {
  assert.equal(proposal.state, 'Executable')
  assert.throws(() => build(current, { kind: 'execute', proposal }), /timelock\/cycle delay/)
  const optimistic = { ...current, pool: { ...current.pool, currentCycle: proposal.executableCycle } }
  await assert.rejects(send(build(optimistic, { kind: 'execute', proposal })), /ExecutionCycleNotReached/)
}
assert.deepEqual(await attached(), [])
await program.methods.testSetCycle(new BN(2)).accounts({ pool }).rpc()
current = await snapshot()
const ascending = [...current.proposals].reverse()
for (const proposal of ascending) await send(build(current, { kind: 'execute', proposal }))
const [link] = PublicKey.findProgramAddressSync([
  Buffer.from('automation_attachment'), pool.toBuffer(), published.address.toBuffer(),
], programKey)
const attachedBooking = await program.account.automationAttachment.fetch(link)
assert.equal(attachedBooking.proposal.toBase58(), ascending[0].address)
assert.deepEqual((await attached()).sort(), [published.address.toBase58(), draft.address.toBase58()].sort())
assert.ok((await snapshot()).proposals.every(proposal => proposal.state === 'Executed'))
console.log('Verified published booking and unlisted receipt reward through localnet attachment governance.')
