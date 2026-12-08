import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Keypair, PublicKey, Transaction, type Connection } from '@solana/web3.js'
import {
  AutomationDeployerFactory,
  REFERENCE_AUTOMATIONS_PROGRAM_ID,
  automationDeployers,
  nextBooking,
  prepareDeployerSpec,
  previewReceiptReward,
  sampleDeployers,
} from '../src/automation-deployers.ts'
import {
  AUTOMATION_DISCRIMINATORS,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  BPF_LOADER_V2_PROGRAM_ID,
  buildDeployProviderInstanceInstruction,
  buildFundAutomationVaultInstruction,
  buildPrepareInstallationInstruction,
  buildStageAutomationSpecInstruction,
  decodeAutomationDeployerHeader,
  decodeAutomationHeader,
  decodeAutomationInstallation,
  decodeAutomationProposalSpec,
  decodePoolAutomationVault,
  decodeRegisteredDeployer,
  deriveInstallationPda,
  deriveInstanceAuthorityPda,
  deriveProgramDataAddress,
  fetchAutomationInstallation,
  fetchAutomationProposalSpec,
  fetchPoolAutomationVault,
  fetchPoolInstallations,
  fetchPublishedDeployers,
  fetchRegisteredDeployer,
  inspectProgramDeployment,
  prepareDeployerPublication,
  searchPublishedDeployers,
} from '../src/automation-chain.ts'
import { encodeAction } from '../src/governance.ts'

const [bookingDeployerSpec, rewardsDeployerSpec] = sampleDeployers
const bookingConfig = automationDeployers.get(bookingDeployerSpec.typeId).defaultConfig()
const rewardsConfig = automationDeployers.get(rewardsDeployerSpec.typeId).defaultConfig()

function encodeBorshString(value: string) {
  const bytes = Buffer.from(value, 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32LE(bytes.length, 0)
  return Buffer.concat([len, bytes])
}

function u16(v: number) {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(v, 0)
  return b
}

function u64(v: bigint) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v, 0)
  return b
}

test('reference booking computes the next weekly session in UTC and validates schedule and policy defaults', () => {
  assert.deepEqual(automationDeployers.prepareConfig(bookingDeployerSpec.typeId, bookingConfig), bookingConfig)
  const next = nextBooking(bookingConfig, new Date('2026-12-08T23:00:00.001Z'))
  assert.equal(next.start.toISOString(), '2026-12-15T23:00:00.000Z')
  assert.equal(next.end.toISOString(), '2026-12-16T00:00:00.000Z')
  assert.equal(next.priceLamports, 20_000_000)
  assert.equal(nextBooking(bookingConfig, new Date('2026-12-08T23:00:00.000Z')).start.toISOString(), '2026-12-08T23:00:00.000Z')
  const encoded = automationDeployers.encodeConfig(bookingDeployerSpec.typeId, bookingConfig)
  assert.deepEqual(automationDeployers.decodeConfig(bookingDeployerSpec.typeId, encoded), bookingConfig)
  const policy = automationDeployers.get(bookingDeployerSpec.typeId).defaultPolicy(bookingConfig)
  assert.equal(policy.perDrawCapLamports, 20_000_000n)
  assert.equal(policy.windowSeconds, 604_800n)
  assert.throws(() => nextBooking({ ...bookingConfig, startUtc: '25:00' }, new Date()), /Use a UTC start time/)
  assert.throws(() => nextBooking(bookingConfig, new Date('invalid')), /Booking date must be valid/)
})

test('reference rewards checks review, category, threshold, and amount', () => {
  assert.deepEqual(automationDeployers.prepareConfig(rewardsDeployerSpec.typeId, rewardsConfig), rewardsConfig)
  const receipt = { category: 'Food pantry supplies', reviewerApproved: true, amountLamports: 25_000_000 }
  assert.equal(previewReceiptReward(rewardsConfig, receipt), 10_000_000)
  assert.equal(previewReceiptReward(rewardsConfig, { ...receipt, amountLamports: 24_999_999 }), 0)
  assert.equal(previewReceiptReward(rewardsConfig, { ...receipt, reviewerApproved: false }), 0)
  assert.equal(previewReceiptReward(rewardsConfig, { ...receipt, category: 'Travel' }), 0)
  assert.throws(() => previewReceiptReward(rewardsConfig, { ...receipt, amountLamports: -1 }), /Receipt amount in lamports must be an integer/)
})

test('factory registers provider deployer adapters with program bindings and rejects invalid specs or configs', () => {
  const factory = new AutomationDeployerFactory()
  const providerProgram = Keypair.generate().publicKey.toBase58()
  const provider = {
    typeId: 'venue/studio-access@2',
    getMetadata: () => ({
      label: 'Studio access',
      provider: 'Venue',
      description: 'Manage access to a studio.',
      deployerProgramId: providerProgram,
      implementationProgramId: providerProgram,
    }),
    defaultConfig: () => ({ limit: 2 }),
    prepare(config: Record<string, unknown>) {
      if (!Number.isInteger(config.limit)) throw new Error('Studio limit must be an integer.')
      return { limit: config.limit }
    },
    encodeConfig(config: Record<string, unknown>) {
      return new TextEncoder().encode(JSON.stringify(this.prepare(config)))
    },
    decodeConfig(bytes: Uint8Array) {
      return this.prepare(JSON.parse(new TextDecoder().decode(bytes)))
    },
    defaultPolicy() {
      return { lifetimeCapLamports: 1000n, perDrawCapLamports: 100n, windowSeconds: 0n, windowCapLamports: 0n, durationSeconds: 3600n }
    },
  }
  factory.register(provider)
  assert.equal(factory.types()[0], provider)
  assert.deepEqual(factory.getMetadata(provider.typeId), provider.getMetadata())
  assert.equal(factory.getMetadata(bookingDeployerSpec.typeId), undefined)
  assert.equal(factory.getMetadata('x/y@01'), undefined)
  assert.equal(automationDeployers.getMetadata(rewardsDeployerSpec.typeId)?.deployerProgramId, REFERENCE_AUTOMATIONS_PROGRAM_ID)
  assert.deepEqual(factory.prepareConfig(provider.typeId, { limit: 4 }), { limit: 4 })
  assert.deepEqual(prepareDeployerSpec(bookingDeployerSpec), bookingDeployerSpec)
  assert.throws(() => factory.register(provider), /Automation deployer already registered/)
  assert.throws(() => factory.register({ ...provider, typeId: 'x/y@01' }), /provider\/name@version/)
  assert.throws(() => factory.prepareConfig(bookingDeployerSpec.typeId, bookingConfig), /No automation deployer registered/)
  assert.throws(() => factory.prepareConfig(provider.typeId, {}), /Studio limit must be an integer/)
  assert.throws(() => prepareDeployerSpec({ ...bookingDeployerSpec, title: 'é'.repeat(41) }), /Title must contain 1–80 UTF-8 bytes/)
  assert.throws(() => prepareDeployerSpec({ ...bookingDeployerSpec, title: '\ud800' }), /Title must contain 1–80 UTF-8 bytes/)
  assert.throws(() => automationDeployers.prepareConfig(bookingDeployerSpec.typeId, { ...bookingConfig, script: 'unexpected' }), /Unsupported automation configuration field/)
})

test('config-free deployer publication, wire headers, per-pool installation, spec staging, and vault decoders enforce on-chain layout', async () => {
  const comfiProgram = Keypair.generate().publicKey
  const providerProgram = new PublicKey(REFERENCE_AUTOMATIONS_PROGRAM_ID)
  const authority = Keypair.generate()
  const pool = Keypair.generate().publicKey

  const pubListed = await prepareDeployerPublication(comfiProgram, providerProgram, authority.publicKey, bookingDeployerSpec, {
    listed: true,
    implementationProgramData: null,
  })
  const pubHidden = await prepareDeployerPublication(comfiProgram, providerProgram, authority.publicKey, rewardsDeployerSpec, {
    listed: false,
    implementationProgramData: null,
  })

  // publish_automation_deployer payload carries only 8-byte discriminator + 1-byte listed flag (no pool config)
  assert.equal(pubListed.publishCatalogInstruction.data.length, 9)

  // Decode provider-owned AutomationDeployer header with trailing custom provider state
  const deployerHeaderBytes = Buffer.concat([
    AUTOMATION_DISCRIMINATORS.AutomationDeployer,
    u16(1),
    authority.publicKey.toBuffer(),
    providerProgram.toBuffer(),
    encodeBorshString(bookingDeployerSpec.typeId),
    encodeBorshString(bookingDeployerSpec.title),
    encodeBorshString(bookingDeployerSpec.description),
    Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
  ])
  const parsedDeployer = decodeAutomationDeployerHeader(pubListed.deployerAddress.toBase58(), providerProgram.toBase58(), deployerHeaderBytes)
  assert.equal(parsedDeployer.authority, authority.publicKey.toBase58())
  assert.equal(parsedDeployer.implementationProgram, providerProgram.toBase58())
  assert.equal(parsedDeployer.typeId, bookingDeployerSpec.typeId)

  // Decode provider-owned Automation instance header with canonical authority bump
  const deployInst = buildDeployProviderInstanceInstruction(providerProgram, comfiProgram, authority.publicKey, pubListed.deployerAddress, pool)
  const [, canonicalBump] = deriveInstanceAuthorityPda(providerProgram, deployInst.instance)
  const instanceHeaderBytes = Buffer.concat([
    AUTOMATION_DISCRIMINATORS.Automation,
    u16(1),
    pool.toBuffer(),
    pubListed.deployerAddress.toBuffer(),
    providerProgram.toBuffer(),
    Buffer.from([canonicalBump, 1]),
    u64(1n),
    Buffer.alloc(32, 0x11),
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ])
  const parsedInstance = decodeAutomationHeader(deployInst.instance.toBase58(), providerProgram.toBase58(), instanceHeaderBytes)
  assert.equal(parsedInstance.parentPool, pool.toBase58())
  assert.equal(parsedInstance.parentDeployer, pubListed.deployerAddress.toBase58())
  assert.equal(parsedInstance.authority, deployInst.instanceAuthority.toBase58())
  assert.equal(parsedInstance.installed, true)

  // Non-canonical bump escalates
  const badBumpBytes = Buffer.from(instanceHeaderBytes)
  badBumpBytes[8 + 2 + 96] = (canonicalBump + 1) & 0xff
  assert.throws(() => decodeAutomationHeader(deployInst.instance.toBase58(), providerProgram.toBase58(), badBumpBytes), /Non-canonical automation authority bump/)

  // RegisteredAutomationDeployer catalog roundtrip & search (pure factory listing)
  const encodeCatalog = (pub: typeof pubListed, listed: boolean, spec: typeof bookingDeployerSpec) => Buffer.concat([
    AUTOMATION_DISCRIMINATORS.RegisteredAutomationDeployer,
    Buffer.from([listed ? 1 : 0]),
    pub.deployerAddress.toBuffer(),
    providerProgram.toBuffer(),
    providerProgram.toBuffer(),
    authority.publicKey.toBuffer(),
    u16(1),
    u64(99n),
    encodeBorshString(spec.typeId),
    encodeBorshString(spec.title),
    encodeBorshString(spec.description),
    Buffer.from([254]),
  ])
  const listedEntry = decodeRegisteredDeployer(pubListed.catalogAddress.toBase58(), encodeCatalog(pubListed, true, bookingDeployerSpec))
  const hiddenEntry = decodeRegisteredDeployer(pubHidden.catalogAddress.toBase58(), encodeCatalog(pubHidden, false, rewardsDeployerSpec))
  assert.ok(pubListed.matches(listedEntry))
  assert.ok(!pubListed.matches({ ...listedEntry, title: 'Changed' }))
  assert.deepEqual(searchPublishedDeployers([hiddenEntry, listedEntry], 'riverside tennis'), [listedEntry])
  assert.deepEqual(searchPublishedDeployers([hiddenEntry, listedEntry], pubListed.deployerAddress.toBase58()), [listedEntry])
  assert.deepEqual(searchPublishedDeployers([hiddenEntry, listedEntry], 'charity'), [])

  // Per-pool config is encoded independently at installation time and fits < 1232 bytes
  const poolConfigBytes = automationDeployers.encodeConfig(bookingDeployerSpec.typeId, {
    ...bookingConfig,
    weekday: 'Thursday',
    startUtc: '18:30',
  })
  const installationPda = deriveInstallationPda(comfiProgram, pool, deployInst.instance)
  const prepInst = buildPrepareInstallationInstruction(
    comfiProgram,
    authority.publicKey,
    pool,
    pubListed.deployerAddress,
    providerProgram,
    providerProgram,
    null,
    deployInst.instance,
  )
  const staged = await buildStageAutomationSpecInstruction(comfiProgram, authority.publicKey, pool, {
    kind: 'Install',
    installation: installationPda.toBase58(),
    expectedGeneration: 0n,
    expectedConfigRevision: 0n,
    approvedDeploymentSlot: 99n,
    expiresAt: 0n,
    updateConfig: true,
    configBytes: poolConfigBytes,
    policy: {
      recipient: deployInst.instanceAuthority.toBase58(),
      startTs: 1_790_000_000n,
      expiryTs: 1_797_000_000n,
      lifetimeCapLamports: 240_000_000n,
      perDrawCapLamports: 20_000_000n,
      windowSeconds: 604_800n,
      windowCapLamports: 20_000_000n,
    },
    governance: {
      voteThreshold: 6667,
      timelockSeconds: 86_400n,
      deadlineCycles: 1n,
      executionMode: 'threshold_met',
      maxPendingProposals: 2,
      proposalRentPayer: authority.publicKey.toBase58(),
    },
    calls: [],
    vaultRecipients: null,
  })
  assert.equal(encodeAction({ kind: 'InstallAutomation', installation: installationPda.toBase58(), specHashHex: staged.specHashHex })[0], 6)
  const specAccountData = Buffer.concat([
    AUTOMATION_DISCRIMINATORS.AutomationProposalSpec,
    pool.toBuffer(),
    staged.specHash,
    staged.instruction.data.subarray(40),
    Buffer.from([253]),
  ])
  const decodedSpec = decodeAutomationProposalSpec(staged.specAddress.toBase58(), specAccountData)
  assert.equal(decodedSpec.spec.kind, 'Install')
  assert.equal(automationDeployers.decodeConfig(bookingDeployerSpec.typeId, decodedSpec.spec.configBytes).weekday, 'Thursday')

  const publishTx = new Transaction({ feePayer: authority.publicKey, recentBlockhash: comfiProgram.toBase58() })
    .add(pubListed.createDeployerInstruction, pubListed.publishCatalogInstruction)
  publishTx.sign(authority)
  assert.ok(publishTx.serialize().length < 1232)

  const installTx = new Transaction({ feePayer: authority.publicKey, recentBlockhash: comfiProgram.toBase58() })
    .add(deployInst.instruction, prepInst.instruction, staged.instruction)
  installTx.sign(authority)
  assert.ok(installTx.serialize().length < 1232)

  const vaultBytes = Buffer.concat([
    AUTOMATION_DISCRIMINATORS.PoolAutomationVault,
    pool.toBuffer(),
    u64(50_000_000n),
    u64(2_000_000n),
    authority.publicKey.toBuffer(),
    authority.publicKey.toBuffer(),
    authority.publicKey.toBuffer(),
    Buffer.from([1, 254]),
  ])
  const decodedVault = decodePoolAutomationVault(pool.toBase58(), 59_000_000n, vaultBytes)
  assert.equal(decodedVault.spendableLamports, 50_000_000n)
  assert.equal(decodedVault.unsolicitedLamports, 7_000_000n)
  assert.throws(() => buildFundAutomationVaultInstruction(comfiProgram, authority.publicKey, pool, 0n), /must be positive/)
  assert.throws(() => decodeRegisteredDeployer(pubListed.catalogAddress.toBase58(), Buffer.alloc(32)), /Invalid registered automation deployer/)
  assert.throws(() => decodeAutomationInstallation(installationPda.toBase58(), Buffer.alloc(32)), /Invalid automation installation/)
})

test('program deployment inspector handles BPF Upgradeable Loader, BPF v2, and escalates on invalid accounts', async () => {
  const impl = Keypair.generate().publicKey
  const upgrader = Keypair.generate().publicKey
  const pdAddress = deriveProgramDataAddress(impl)
  const pdBuffer = Buffer.alloc(45)
  pdBuffer.writeUInt32LE(3, 0)
  pdBuffer.writeBigUInt64LE(777n, 4)
  pdBuffer[12] = 1
  upgrader.toBuffer().copy(pdBuffer, 13)

  const upgradeableConn = {
    getAccountInfo: async (key: PublicKey) => {
      if (key.equals(impl)) return { executable: true, owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID, data: Buffer.alloc(36) }
      if (key.equals(pdAddress)) return { executable: false, owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID, data: pdBuffer }
      return null
    },
  } as unknown as Connection
  const inspected = await inspectProgramDeployment(upgradeableConn, impl)
  assert.equal(inspected.deployedSlot, 777n)
  assert.equal(inspected.upgradeAuthority, upgrader.toBase58())
  assert.ok(inspected.programData?.equals(pdAddress))

  const v2Conn = {
    getAccountInfo: async () => ({ executable: true, owner: BPF_LOADER_V2_PROGRAM_ID, data: Buffer.alloc(0) }),
  } as unknown as Connection
  assert.deepEqual(await inspectProgramDeployment(v2Conn, impl), { programData: null, deployedSlot: 0n, upgradeAuthority: null })

  const nonExecConn = {
    getAccountInfo: async () => ({ executable: false, owner: BPF_LOADER_V2_PROGRAM_ID, data: Buffer.alloc(0) }),
  } as unknown as Connection
  await assert.rejects(inspectProgramDeployment(nonExecConn, impl), /missing or not executable/)
})

test('automation RPC clients surface malformed and foreign-owner responses without evading errors', async () => {
  const program = Keypair.generate().publicKey
  const signer = Keypair.generate().publicKey
  const connection = {
    getAccountInfo: async () => ({ owner: signer, lamports: 1000, data: Buffer.alloc(0) }),
    getProgramAccounts: async () => [{ pubkey: signer, account: { data: Buffer.alloc(8) } }],
  } as unknown as Connection
  await assert.rejects(fetchRegisteredDeployer(connection, program, signer), /belongs to another program/)
  await assert.rejects(fetchAutomationInstallation(connection, program, signer), /belongs to another program/)
  await assert.rejects(fetchAutomationProposalSpec(connection, program, signer), /belongs to another program/)
  await assert.rejects(fetchPoolAutomationVault(connection, program, signer), /belongs to another program/)
  await assert.rejects(fetchPublishedDeployers(connection, program), /Invalid registered automation deployer/)
  await assert.rejects(fetchPoolInstallations(connection, program, signer), /Invalid automation installation/)
  assert.equal(createHash('sha256').update('account:AutomationDeployer').digest().subarray(0, 8).equals(AUTOMATION_DISCRIMINATORS.AutomationDeployer), true)
})
