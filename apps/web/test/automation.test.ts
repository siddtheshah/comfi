import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { Keypair, PublicKey, Transaction, type Connection } from '@solana/web3.js'
import { createAutomationAuthor, createAutomationAuthoringMiddleware } from '../server/automation-authoring.mjs'
import { AutomationDeployerFactory, automationDeployers, nextBooking, previewReceiptReward, sampleAutomations } from '../src/automation-deployers.ts'
import { authorAutomation, decodeAutomationManifest, fetchAutomationAttachments, fetchAutomationManifest, fetchPublishedAutomations, prepareAutomationPublication, searchAutomations } from '../src/automation-chain.ts'
import { encodeAction } from '../src/governance.ts'

const [booking, rewards] = sampleAutomations

test('reference booking computes the next weekly session in UTC and validates the schedule', () => {
  assert.deepEqual(automationDeployers.prepare(booking), booking)
  const next = nextBooking(booking.config, new Date('2026-12-08T23:00:00.001Z'))
  assert.equal(next.start.toISOString(), '2026-12-15T23:00:00.000Z')
  assert.equal(next.end.toISOString(), '2026-12-16T00:00:00.000Z')
  assert.equal(next.priceLamports, 20_000_000)
  assert.equal(nextBooking(booking.config, new Date('2026-12-08T23:00:00.000Z')).start.toISOString(), '2026-12-08T23:00:00.000Z')
  assert.throws(() => nextBooking({ ...booking.config, startUtc: '25:00' }, new Date()), /Use a UTC start time/)
  assert.throws(() => nextBooking(booking.config, new Date('invalid')), /Booking date must be valid/)
})

test('reference rewards checks review, category, threshold, and amount', () => {
  assert.deepEqual(automationDeployers.prepare(rewards), rewards)
  const receipt = { category: 'Food pantry supplies', reviewerApproved: true, amountLamports: 25_000_000 }
  assert.equal(previewReceiptReward(rewards.config, receipt), 10_000_000)
  assert.equal(previewReceiptReward(rewards.config, { ...receipt, amountLamports: 24_999_999 }), 0)
  assert.equal(previewReceiptReward(rewards.config, { ...receipt, reviewerApproved: false }), 0)
  assert.equal(previewReceiptReward(rewards.config, { ...receipt, category: 'Travel' }), 0)
  assert.throws(() => previewReceiptReward(rewards.config, { ...receipt, amountLamports: -1 }), /Receipt amount in lamports must be an integer/)
})

test('factory registers distinct provider types and rejects invalid drafts', () => {
  const factory = new AutomationDeployerFactory()
  const provider = {
    typeId: 'venue/studio-access@2',
    authoringInstructions: 'Use an integer limit.',
    getMetadata: () => ({ label: 'Studio access', provider: 'Venue', description: 'Manage access to a studio.' }),
    prepare(config: Record<string, unknown>) {
      if (!Number.isInteger(config.limit)) throw new Error('Studio limit must be an integer.')
      return { limit: config.limit }
    },
  }
  factory.register(provider)
  assert.equal(factory.types()[0], provider)
  assert.deepEqual(factory.getMetadata(provider.typeId), provider.getMetadata())
  assert.equal(factory.getMetadata(booking.typeId), undefined)
  assert.equal(factory.getMetadata('x/y@01'), undefined)
  assert.equal(automationDeployers.getMetadata(rewards.typeId)?.label, 'Receipt reward')
  assert.deepEqual(factory.prepare({ ...booking, typeId: provider.typeId, config: { limit: 4 } }).config, { limit: 4 })
  assert.throws(() => factory.register(provider), /Automation deployer already registered/)
  assert.throws(() => factory.register({ ...provider, typeId: 'x/y@01' }), /provider\/name@version/)
  assert.throws(() => factory.prepare(booking), /No automation deployer registered/)
  assert.throws(() => factory.prepare({ ...booking, typeId: provider.typeId, config: {} }), /Studio limit must be an integer/)
  assert.throws(() => automationDeployers.prepare({ ...booking, title: 'é'.repeat(41) }), /Title must contain 1–80 UTF-8 bytes/)
  assert.throws(() => automationDeployers.prepare({ ...booking, title: '\ud800' }), /Title must contain 1–80 UTF-8 bytes/)
  assert.throws(() => automationDeployers.prepare({ ...booking, config: { ...booking.config, script: 'unexpected' } }), /Unsupported automation configuration field/)
})

test('publication preserves immutable reviewed contents and only listed manifests are searchable', async () => {
  const program = Keypair.generate().publicKey
  const publisher = Keypair.generate()
  const publication = await prepareAutomationPublication(program, publisher.publicKey, booking, true)
  const unlisted = await prepareAutomationPublication(program, publisher.publicKey, rewards, false)
  const decode = (address: PublicKey, bytes: Buffer) => decodeAutomationManifest(address.toBase58(), Buffer.concat([
    createHash('sha256').update('account:AutomationManifest').digest().subarray(0, 8),
    bytes.subarray(40, 41), publisher.publicKey.toBuffer(), bytes.subarray(41),
  ]))
  const manifest = decode(publication.address, publication.instruction.data)
  const hidden = decode(unlisted.address, unlisted.instruction.data)
  assert.ok(publication.matches(manifest))
  assert.ok(!publication.matches({ ...manifest, title: 'Different title' }))
  assert.deepEqual(searchAutomations([hidden, manifest], 'tennis booking'), [manifest])
  assert.deepEqual(searchAutomations([hidden, manifest], publisher.publicKey.toBase58()), [manifest])
  assert.deepEqual(searchAutomations([hidden, manifest], 'charity'), [])
  assert.equal((await prepareAutomationPublication(program, publisher.publicKey, booking, true)).address.toBase58(), manifest.address)
  const revision = await prepareAutomationPublication(program, publisher.publicKey, { ...booking, title: 'Revised booking' }, true)
  assert.ok(!revision.address.equals(publication.address))
  const bom = await prepareAutomationPublication(program, publisher.publicKey, { ...booking, title: '\ufeffTennis' }, true)
  assert.ok(bom.matches(decode(bom.address, bom.instruction.data)))
  assert.equal(encodeAction({ kind: 'AttachAutomation', manifest: manifest.address })[0], 6)
  assert.throws(() => decodeAutomationManifest(manifest.address, Buffer.alloc(100)), /Invalid automation manifest account/)
  await assert.rejects(prepareAutomationPublication(program, publisher.publicKey, { ...booking, title: 'a'.repeat(81) }, true), /field limits/)
  const tx = new Transaction({ feePayer: publisher.publicKey, recentBlockhash: program.toBase58() }).add(publication.instruction)
  tx.sign(publisher)
  assert.ok(tx.serialize().length < 1232)
})

test('server authoring returns a validated draft and rejects invalid model and client input', async () => {
  let requests = 0
  const author = createAutomationAuthor({ apiKey: 'server-test-key', request: async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer server-test-key')
    const body = JSON.parse(options.body as string)
    assert.equal(body.input, 'Book a court')
    assert.equal(body.store, false)
    assert.match(body.instructions, /comfi\/weekly-booking@1/)
    const payload = requests++ === 0 ? booking : { ...booking, config: { priceLamports: -1 } }
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(payload) }] }] })
  } })
  assert.deepEqual(await author({ typeId: booking.typeId, prompt: 'Book a court' }), booking)
  await assert.rejects(author({ typeId: booking.typeId, prompt: 'Book a court' }), /did not return a valid draft/)
  await assert.rejects(author({ typeId: 'unknown', prompt: 'Book a court' }), /Choose a registered automation type/)
  await assert.rejects(author({ typeId: booking.typeId, prompt: '' }), /1–2000 characters/)
  await assert.rejects(createAutomationAuthor({})({ typeId: booking.typeId, prompt: 'Book a court' }), /needs a server configured with an OpenAI API key/)
  assert.equal(requests, 2)
})


test('authoring HTTP route validates requests before making provider calls', async t => {
  const handle = createAutomationAuthoringMiddleware({})
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const target = `http://127.0.0.1:${address.port}/api/automations/draft`
  const headers = { 'content-type': 'application/json' }
  const post = (body: string, overrides: Record<string, string> = {}) => fetch(target, {
    method: 'POST', headers: { ...headers, ...overrides }, body,
  })
  const data = JSON.stringify({ typeId: booking.typeId, prompt: 'Book a court' })
  assert.equal((await fetch(target)).status, 405)
  assert.equal((await post(data, { origin: 'https://unrelated.example' })).status, 403)
  assert.equal((await post(data, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post('[')).status, 400)
  assert.equal((await post('a'.repeat(17_000))).status, 413)
  const unconfigured = await post(data)
  assert.equal(unconfigured.status, 503)
  assert.match((await unconfigured.json()).error, /needs a server configured with an OpenAI API key/)
})


test('automation RPC and browser clients surface malformed and failed responses', async t => {
  const program = Keypair.generate().publicKey
  const signer = Keypair.generate().publicKey
  const connection = {
    getAccountInfo: async () => ({ owner: signer, data: Buffer.alloc(0) }),
    getProgramAccounts: async () => [{ pubkey: signer, account: { data: Buffer.alloc(8) } }],
  } as unknown as Connection
  await assert.rejects(fetchAutomationManifest(connection, program, signer), /belongs to another program/)
  await assert.rejects(fetchPublishedAutomations(connection, program), /Invalid automation manifest account/)
  await assert.rejects(fetchAutomationAttachments(connection, program, signer), /Invalid automation attachment account/)

  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Authoring is unavailable for this server.' }, { status: 503 }))
  await assert.rejects(authorAutomation(booking.typeId, 'Book a court'), /Authoring is unavailable for this server/)
})
