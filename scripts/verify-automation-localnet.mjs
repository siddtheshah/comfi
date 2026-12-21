import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { getOrCreateAssociatedTokenAccount, getAccount } from '@solana/spl-token'
const { AnchorProvider, Program, Wallet } = anchor
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import {
  buildDeployProviderInstanceInstruction,
  buildFundAutomationVaultInstruction,
  buildPrepareInstallationInstruction,
  buildStageAutomationSpecInstruction,
  deriveAutomationSettlementPda,
  deriveAutomationVaultPda,
  deriveInstallationPda,
  deriveProposalSpecPda,
  fetchPoolAutomationVault,
  fetchPoolInstallations,
  fetchPublishedDeployers,
  inspectProgramDeployment,
  prepareDeployerPublication,
} from '../apps/web/src/automation-chain.ts'
import {
  REFERENCE_AUTOMATIONS_PROGRAM_ID,
  automationDeployers,
  prepareDeployerSpec,
  sampleDeployers,
} from '../apps/web/src/automation-deployers.ts'
import { automationSpenderId, deriveAta, buildGovernanceTransaction, deriveCycleElectoratePda, encodeAction, fetchGovernance } from '../apps/web/src/governance.ts'

const rpc = new URL(process.env.COMFI_LOCALNET_RPC ?? 'http://127.0.0.1:8899')
assert.ok(['127.0.0.1', 'localhost'].includes(rpc.hostname), 'Automation verification requires localnet.')
const fixture = resolve(process.env.COMFI_LOCALNET_STATE_DIR ?? '.localnet')
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const { pool: poolAddress, programId, mint: mintAddress } = await readJson(
  process.env.COMFI_LOCALNET_STATE_DIR ? resolve(fixture, 'localnet.json') : 'localnet.json',
)
const creator = Keypair.fromSecretKey(Uint8Array.from(await readJson(resolve(fixture, 'creator.json'))))
const connection = new Connection(rpc.toString(), 'confirmed')
const pool = new PublicKey(poolAddress)
const comfiKey = new PublicKey(programId)
const providerKey = new PublicKey(REFERENCE_AUTOMATIONS_PROGRAM_ID)
const provider = new AnchorProvider(connection, new Wallet(creator), { commitment: 'confirmed' })
const comfi = new Program(await readJson('target/idl/comfi.json'), provider)
const refProvider = new Program(await readJson('target/idl/reference_automations.json'), provider)
assert.ok(comfi.programId.equals(comfiKey), 'Localnet fixture and ComFi IDL must select the same program.')
assert.ok(refProvider.programId.equals(providerKey), 'Reference automations IDL must select the provider program.')

const [member] = PublicKey.findProgramAddressSync(
  [Buffer.from('member'), pool.toBuffer(), creator.publicKey.toBuffer()],
  comfiKey,
)
const snapshot = () => fetchGovernance(connection, programId, poolAddress)
const build = (state, action) => buildGovernanceTransaction(programId, creator.publicKey.toBase58(), state, action)
const send = (tx, signers = []) => provider.sendAndConfirm(tx, signers)
const sha256 = text => createHash('sha256').update(text).digest()

const initial = await snapshot()
assert.ok(
  initial.pool.testingEnabled && initial.pool.currentCycle === 0n && initial.proposals.length === 0,
  'Bootstrap a fresh cycle-zero testing pool.',
)

const deployment = await inspectProgramDeployment(connection, providerKey)
const venueOperator = Keypair.generate()
const receiptReviewer = Keypair.generate()
const externalClaimant = Keypair.generate()

const [bookingSpec, rewardSpec] = sampleDeployers.map(sample =>
  prepareDeployerSpec({ ...sample, title: `${sample.title} · Pool ${initial.pool.id}` }),
)
const bookingPoolConfigBytes = automationDeployers.encodeConfig(
  bookingSpec.typeId,
  automationDeployers.get(bookingSpec.typeId).defaultConfig(),
)
const rewardPoolConfigBytes = automationDeployers.encodeConfig(
  rewardSpec.typeId,
  automationDeployers.get(rewardSpec.typeId).defaultConfig(),
)

// 1. Deploy two provider AutomationDeployer factory accounts (listed booking, unlisted receipt rewards)
const bookingPub = await prepareDeployerPublication(comfiKey, providerKey, creator.publicKey, bookingSpec, {
  listed: true,
  serviceAuthority: venueOperator.publicKey,
  implementationProgramData: deployment.programData,
})
const rewardPub = await prepareDeployerPublication(comfiKey, providerKey, creator.publicKey, rewardSpec, {
  listed: false,
  serviceAuthority: receiptReviewer.publicKey,
  implementationProgramData: deployment.programData,
})

// Negative check: publishing catalog entry before creating the on-chain AutomationDeployer fails
await assert.rejects(
  send(new Transaction().add(bookingPub.publishCatalogInstruction)),
  /InvalidAutomationDeployer/,
)

await send(new Transaction().add(bookingPub.createDeployerInstruction, bookingPub.publishCatalogInstruction))
await send(new Transaction().add(rewardPub.createDeployerInstruction, rewardPub.publishCatalogInstruction))

const catalog = await fetchPublishedDeployers(connection, comfiKey)
assert.ok(catalog.some(entry => bookingPub.matches(entry)))
assert.ok(!catalog.some(entry => rewardPub.matches(entry)))

// 2. Deploy per-pool Automation instances via parent AutomationDeployer & prepare ComFi links
const bookingDeployInst = buildDeployProviderInstanceInstruction(
  providerKey,
  comfiKey,
  creator.publicKey,
  bookingPub.deployerAddress,
  pool,
)
const rewardDeployInst = buildDeployProviderInstanceInstruction(
  providerKey,
  comfiKey,
  creator.publicKey,
  rewardPub.deployerAddress,
  pool,
)
const bookingPrep = buildPrepareInstallationInstruction(
  comfiKey,
  creator.publicKey,
  pool,
  bookingPub.deployerAddress,
  providerKey,
  providerKey,
  deployment.programData,
  bookingDeployInst.instance,
)
const rewardPrep = buildPrepareInstallationInstruction(
  comfiKey,
  creator.publicKey,
  pool,
  rewardPub.deployerAddress,
  providerKey,
  providerKey,
  deployment.programData,
  rewardDeployInst.instance,
)

await send(new Transaction().add(bookingDeployInst.instruction, bookingPrep.instruction))
await send(new Transaction().add(rewardDeployInst.instruction, rewardPrep.instruction))

// Verify parent deployer tracked deployed_instances = 1, active_installations = 0 (zero treasury access!)
let onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
assert.equal(onChainBookingDeployer.deployedInstances.toNumber(), 1)
assert.equal(onChainBookingDeployer.activeInstallations.toNumber(), 0)

// 3. Stage & propose SOL vault configuration + both InstallAutomation proposals in cycle 0
let state = await snapshot()
const vaultSpec = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'ConfigureVault',
  installation: SystemProgram.programId.toBase58(),
  expectedGeneration: 0n,
  expectedConfigRevision: 0n,
  approvedDeploymentSlot: 0n,
  expiresAt: 0n,
  updateConfig: false,
  configBytes: new Uint8Array(),
  policy: null,
  governance: null,
  calls: [],
  vaultRecipients: {
    creditedClosureRecipient: creator.publicKey.toBase58(),
    rentClosureRecipient: creator.publicKey.toBase58(),
    unsolicitedClosureRecipient: creator.publicKey.toBase58(),
  },
})
await send(
  new Transaction().add(
    vaultSpec.instruction,
    ...build(state, { kind: 'create', action: { kind: 'ConfigureAutomationVault', specHashHex: vaultSpec.specHashHex } }).instructions,
  ),
)

state = await snapshot()
const bookingInstallSpec = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'Install',
  installation: bookingPrep.installation.toBase58(),
  expectedGeneration: 0n,
  expectedConfigRevision: 0n,
  approvedDeploymentSlot: deployment.deployedSlot,
  expiresAt: 0n,
  updateConfig: true,
  configBytes: bookingPoolConfigBytes,
  policy: {
    recipient: bookingDeployInst.instanceAuthority.toBase58(),
    startTs: state.now - 60n,
    expiryTs: state.now + 86_400n * 30n,
    lifetimeCapLamports: 60_000_000n,
    perDrawCapLamports: 20_000_000n,
    windowSeconds: 604_800n,
    windowCapLamports: 20_000_000n,
  },
  governance: {
    voteThreshold: 6667,
    timelockSeconds: 0n,
    deadlineCycles: 1n,
    executionMode: 'threshold_met',
    maxPendingProposals: 1,
    proposalRentPayer: creator.publicKey.toBase58(),
  },
  calls: [],
  vaultRecipients: null,
})
await send(
  new Transaction().add(
    bookingInstallSpec.instruction,
    ...build(state, {
      kind: 'create',
      action: { kind: 'InstallAutomation', installation: bookingPrep.installation.toBase58(), specHashHex: bookingInstallSpec.specHashHex },
    }).instructions,
  ),
)

state = await snapshot()
const rewardInstallSpec = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'Install',
  installation: rewardPrep.installation.toBase58(),
  expectedGeneration: 0n,
  expectedConfigRevision: 0n,
  approvedDeploymentSlot: deployment.deployedSlot,
  expiresAt: 0n,
  updateConfig: true,
  configBytes: rewardPoolConfigBytes,
  policy: {
    recipient: rewardDeployInst.instanceAuthority.toBase58(),
    startTs: state.now - 60n,
    expiryTs: state.now + 86_400n * 30n,
    lifetimeCapLamports: 30_000_000n,
    perDrawCapLamports: 10_000_000n,
    windowSeconds: 0n,
    windowCapLamports: 0n,
  },
  governance: {
    voteThreshold: 6667,
    timelockSeconds: 0n,
    deadlineCycles: 1n,
    executionMode: 'threshold_met',
    maxPendingProposals: 1,
    proposalRentPayer: creator.publicKey.toBase58(),
  },
  calls: [],
  vaultRecipients: null,
})
await send(
  new Transaction().add(
    rewardInstallSpec.instruction,
    ...build(state, {
      kind: 'create',
      action: { kind: 'InstallAutomation', installation: rewardPrep.installation.toBase58(), specHashHex: rewardInstallSpec.specHashHex },
    }).instructions,
  ),
)

// Negative check: referencing a missing installation or wrong spec hash in create_proposal fails
state = await snapshot()
await assert.rejects(
  send(
    build(state, {
      kind: 'create',
      action: { kind: 'InstallAutomation', installation: Keypair.generate().publicKey.toBase58(), specHashHex: bookingInstallSpec.specHashHex },
    }),
  ),
  /InvalidAutomationInstallation/,
)

const [globalPda] = PublicKey.findProgramAddressSync([Buffer.from('global')], comfiKey)
const tokenProgramId = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const creatorUsdc = deriveAta(creator.publicKey, new PublicKey(mintAddress))
const rollCycle = async () => {
  const state = await comfi.account.pool.fetch(pool)
  const cycleElectorate = deriveCycleElectoratePda(comfiKey, pool, BigInt(state.currentCycle.toString()))
  return comfi.methods
    .testRollCycle()
    .accounts({ pool, cranker: creator.publicKey, cycleElectorate })
    .remainingAccounts([{ pubkey: member, isWritable: true, isSigner: false }])
    .rpc()
}
const topUpCreator = amount =>
  comfi.methods
    .deposit(new BN(amount))
    .accounts({
      memberWallet: creator.publicKey,
      global: globalPda,
      pool,
      member,
      sourceUsdc: creatorUsdc,
      vault: new PublicKey(initial.pool.vault),
      tokenProgram: tokenProgramId,
    })
    .rpc()

// 4. Advance to cycle 1, vote & finalize all 3 proposals, advance to cycle 2 & execute
await rollCycle()

state = await snapshot()
assert.equal(state.proposals.length, 3)
for (const p of state.proposals) {
  await send(build(state, { kind: 'vote', proposal: p, approve: true }))
  await comfi.methods.testFinalizeProposal().accounts({ pool, proposal: new PublicKey(p.address) }).rpc()
}

await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
for (const p of [...state.proposals].reverse()) {
  await send(build(state, { kind: 'execute', proposal: p }))
}

// Verify CPI install hook mutated parent deployer active_installations = 1 on both deployers
onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
let onChainRewardDeployer = await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)
assert.equal(onChainBookingDeployer.activeInstallations.toNumber(), 1)
assert.equal(onChainRewardDeployer.activeInstallations.toNumber(), 1)

const activeInstallations = await fetchPoolInstallations(connection, comfiKey, pool)
assert.equal(activeInstallations.length, 2)
assert.ok(activeInstallations.every(inst => inst.status === 'Active' && inst.generation === 1n))

// 5. Fund PoolAutomationVault with 100M credited lamports + 5M unsolicited lamports
const vaultPda = deriveAutomationVaultPda(comfiKey, pool)
await send(
  new Transaction().add(
    buildFundAutomationVaultInstruction(comfiKey, creator.publicKey, pool, 100_000_000n),
    SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: vaultPda, lamports: 5_000_000 }),
  ),
)
let vaultState = await fetchPoolAutomationVault(connection, comfiKey, pool)
assert.equal(vaultState.creditedLamports, 100_000_000n)
assert.equal(vaultState.spendableLamports, 100_000_000n)
assert.equal(vaultState.unsolicitedLamports, 5_000_000n)

// 6. Execute weekly court booking -> interacts with parent deployer, pulls 20M SOL, pays venueOperator
const bookingReq1 = sha256('booking-slot-2026-w50')
const bookingSettlement1 = deriveAutomationSettlementPda(comfiKey, bookingPrep.installation, 1n, bookingReq1)
await refProvider.methods
  .bookWeeklySlot(new BN(202650), [...bookingReq1])
  .accounts({
    payer: creator.publicKey,
    serviceAuthority: venueOperator.publicKey,
    automation: bookingDeployInst.instance,
    parentDeployer: bookingPub.deployerAddress,
    instanceAuthority: bookingDeployInst.instanceAuthority,
    comfiProgram: comfiKey,
    pool,
    installation: bookingPrep.installation,
    automationVault: vaultPda,
    policyRecipient: bookingDeployInst.instanceAuthority,
    venuePayout: venueOperator.publicKey,
    implementationProgram: providerKey,
    implementationProgramData: deployment.programData,
    settlement: bookingSettlement1,
    systemProgram: SystemProgram.programId,
  })
  .signers([venueOperator])
  .rpc()

assert.equal(await connection.getBalance(venueOperator.publicKey, 'confirmed'), 20_000_000)
onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
assert.equal(onChainBookingDeployer.reservedSlotKey.toNumber(), 202650)
assert.equal(onChainBookingDeployer.totalSettledLamports.toNumber(), 20_000_000)

// Negative checks: parent deployer prevents double-booking same slot; weekly window cap blocks second slot in same window
const bookingReq2 = sha256('booking-slot-2026-w50-dup')
await assert.rejects(
  refProvider.methods
    .bookWeeklySlot(new BN(202650), [...bookingReq2])
    .accounts({
      payer: creator.publicKey,
      serviceAuthority: venueOperator.publicKey,
      automation: bookingDeployInst.instance,
      parentDeployer: bookingPub.deployerAddress,
      instanceAuthority: bookingDeployInst.instanceAuthority,
      comfiProgram: comfiKey,
      pool,
      installation: bookingPrep.installation,
      automationVault: vaultPda,
      policyRecipient: bookingDeployInst.instanceAuthority,
      venuePayout: venueOperator.publicKey,
      implementationProgram: providerKey,
      implementationProgramData: deployment.programData,
      settlement: deriveAutomationSettlementPda(comfiKey, bookingPrep.installation, 1n, bookingReq2),
      systemProgram: SystemProgram.programId,
    })
    .signers([venueOperator])
    .rpc(),
  /SlotAlreadyBookedOnDeployer/,
)

const bookingReq3 = sha256('booking-slot-2026-w51-early')
await assert.rejects(
  refProvider.methods
    .bookWeeklySlot(new BN(202651), [...bookingReq3])
    .accounts({
      payer: creator.publicKey,
      serviceAuthority: venueOperator.publicKey,
      automation: bookingDeployInst.instance,
      parentDeployer: bookingPub.deployerAddress,
      instanceAuthority: bookingDeployInst.instanceAuthority,
      comfiProgram: comfiKey,
      pool,
      installation: bookingPrep.installation,
      automationVault: vaultPda,
      policyRecipient: bookingDeployInst.instanceAuthority,
      venuePayout: venueOperator.publicKey,
      implementationProgram: providerKey,
      implementationProgramData: deployment.programData,
      settlement: deriveAutomationSettlementPda(comfiKey, bookingPrep.installation, 1n, bookingReq3),
      systemProgram: SystemProgram.programId,
    })
    .signers([venueOperator])
    .rpc(),
  /AutomationAllowanceInsufficient/,
)

// 7. Execute charity receipt reward -> verifies reviewer on parent deployer & pays external non-member claimant
const receiptHash = sha256('receipt-food-pantry-001')
const rewardReq1 = sha256('claim-req-001')
const [claimRecord] = PublicKey.findProgramAddressSync(
  [Buffer.from('receipt_claim'), rewardDeployInst.instance.toBuffer(), receiptHash],
  providerKey,
)
await refProvider.methods
  .claimReceiptReward([...receiptHash], 'Food pantry supplies', new BN(30_000_000), [...rewardReq1])
  .accounts({
    payer: creator.publicKey,
    reviewer: receiptReviewer.publicKey,
    automation: rewardDeployInst.instance,
    parentDeployer: rewardPub.deployerAddress,
    claimRecord,
    instanceAuthority: rewardDeployInst.instanceAuthority,
    claimant: externalClaimant.publicKey,
    comfiProgram: comfiKey,
    pool,
    installation: rewardPrep.installation,
    automationVault: vaultPda,
    policyRecipient: rewardDeployInst.instanceAuthority,
    implementationProgram: providerKey,
    implementationProgramData: deployment.programData,
    settlement: deriveAutomationSettlementPda(comfiKey, rewardPrep.installation, 1n, rewardReq1),
    systemProgram: SystemProgram.programId,
  })
  .signers([receiptReviewer])
  .rpc()

assert.equal(await connection.getBalance(externalClaimant.publicKey, 'confirmed'), 10_000_000)
onChainRewardDeployer = await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)
assert.equal(onChainRewardDeployer.totalSettledOperations.toNumber(), 1)
assert.equal(onChainRewardDeployer.totalSettledLamports.toNumber(), 10_000_000)

// Duplicate receipt rejected even under a brand-new request_id
const rewardReqDup = sha256('claim-req-002-different-id')
await assert.rejects(
  refProvider.methods
    .claimReceiptReward([...receiptHash], 'Food pantry supplies', new BN(30_000_000), [...rewardReqDup])
    .accounts({
      payer: creator.publicKey,
      reviewer: receiptReviewer.publicKey,
      automation: rewardDeployInst.instance,
      parentDeployer: rewardPub.deployerAddress,
      claimRecord,
      instanceAuthority: rewardDeployInst.instanceAuthority,
      claimant: externalClaimant.publicKey,
      comfiProgram: comfiKey,
      pool,
      installation: rewardPrep.installation,
      automationVault: vaultPda,
      policyRecipient: rewardDeployInst.instanceAuthority,
      implementationProgram: providerKey,
      implementationProgramData: deployment.programData,
      settlement: deriveAutomationSettlementPda(comfiKey, rewardPrep.installation, 1n, rewardReqDup),
      systemProgram: SystemProgram.programId,
    })
    .signers([receiptReviewer])
    .rpc(),
  /already in use/,
)

// 8. Exercise automation-originated InvokeAutomation proposal + ordered CPI call batch + UninstallAutomation
state = await snapshot()
const callTag = sha256('governed-audit-note-1')
const recordCallDisc = createHash('sha256').update('global:record_governed_call').digest().subarray(0, 8)
const invokeSpec = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'Invoke',
  installation: bookingPrep.installation.toBase58(),
  expectedGeneration: 1n,
  expectedConfigRevision: 1n,
  approvedDeploymentSlot: deployment.deployedSlot,
  expiresAt: state.now + 3600n,
  updateConfig: false,
  configBytes: new Uint8Array(),
  policy: null,
  governance: null,
  calls: [{
    instructionData: Buffer.concat([recordCallDisc, callTag]),
    accounts: [
      { pubkey: bookingDeployInst.instance.toBase58(), isWritable: true },
      { pubkey: bookingPub.deployerAddress.toBase58(), isWritable: true },
    ],
  }],
  vaultRecipients: null,
})
await send(new Transaction().add(invokeSpec.instruction))

const invokeAction = {
  kind: 'InvokeAutomation',
  installation: bookingPrep.installation.toBase58(),
  specHashHex: invokeSpec.specHashHex,
}
const nextPropBuf = Buffer.alloc(8)
nextPropBuf.writeBigUInt64LE(state.pool.nextProposalId, 0)
const [autoProposalPda] = PublicKey.findProgramAddressSync(
  [Buffer.from('proposal'), pool.toBuffer(), nextPropBuf],
  comfiKey,
)
await refProvider.methods
  .submitAutomationProposal(Buffer.from(encodeAction(invokeAction)))
  .accounts({
    providerAuthority: creator.publicKey,
    proposalRentPayer: creator.publicKey,
    automation: bookingDeployInst.instance,
    parentDeployer: bookingPub.deployerAddress,
    instanceAuthority: bookingDeployInst.instanceAuthority,
    comfiProgram: comfiKey,
    pool,
    installation: bookingPrep.installation,
    implementationProgram: providerKey,
    implementationProgramData: deployment.programData,
    proposalSpec: deriveProposalSpecPda(comfiKey, pool, invokeSpec.specHash),
    proposal: autoProposalPda,
    systemProgram: SystemProgram.programId,
  })
  .rpc()

state = await snapshot()
const createdAutoProp = state.proposals.find(p => p.address === autoProposalPda.toBase58())
assert.ok(createdAutoProp && createdAutoProp.origin === 'automation')

// Exercise the same USDC treasury limits and withdrawal requests as members.
const booking = state.installations.find(i => i.address === bookingPrep.installation.toBase58())
const spender = automationSpenderId(programId, booking)
const usdcAccount = async owner => (await getOrCreateAssociatedTokenAccount(
  connection, creator, new PublicKey(mintAddress), owner, true, 'confirmed',
)).address
const automationUsdc = await usdcAccount(bookingDeployInst.instanceAuthority)
const venueUsdc = await usdcAccount(venueOperator.publicKey)
const balance = async address => (await getAccount(connection, address, 'confirmed')).amount
const requestUsdc = async (amount, recipient, requiresProposal = false, operator = venueOperator) => {
  const { nextRequestId } = await comfi.account.pool.fetch(pool)
  const [request] = PublicKey.findProgramAddressSync(
    [Buffer.from('request'), pool.toBuffer(), nextRequestId.toArrayLike(Buffer, 'le', 8)], comfiKey,
  )
  await refProvider.methods.testRequestUsdc(recipient, new BN(amount), [...sha256('court fee')], requiresProposal)
    .accounts({
      payer: creator.publicKey, serviceAuthority: operator.publicKey,
      parentDeployer: bookingPub.deployerAddress, automation: bookingDeployInst.instance,
      instanceAuthority: bookingDeployInst.instanceAuthority, comfiProgram: comfiKey, pool,
      installation: bookingPrep.installation, implementationProgram: providerKey,
      implementationProgramData: deployment.programData, request, systemProgram: SystemProgram.programId,
    }).signers([operator]).rpc()
  assert.equal((await comfi.account.withdrawalRequest.fetch(request)).requester.toBase58(), spender)
  return request.toBase58()
}
const requestIdBefore = (await comfi.account.pool.fetch(pool)).nextRequestId
await assert.rejects(requestUsdc(0, automationUsdc), /InvalidAmount/)
await assert.rejects(requestUsdc(1, automationUsdc, false, receiptReviewer), /ConstraintHasOne/)
const [unauthorizedRequest] = PublicKey.findProgramAddressSync(
  [Buffer.from('request'), pool.toBuffer(), requestIdBefore.toArrayLike(Buffer, 'le', 8)], comfiKey,
)
await assert.rejects(comfi.methods.requestAutomationWithdrawal({
  recipient: automationUsdc, amount: new BN(1), justificationHash: [...sha256('invalid signer')], requiresProposal: false,
}).accountsStrict({
  payer: creator.publicKey, instanceAuthority: creator.publicKey, pool,
  installation: bookingPrep.installation, implementationProgram: providerKey,
  implementationProgramData: deployment.programData, request: unauthorizedRequest, systemProgram: SystemProgram.programId,
}).rpc(), /Unauthorized/)
assert.ok((await comfi.account.pool.fetch(pool)).nextRequestId.eq(requestIdBefore))
assert.equal(await connection.getAccountInfo(unauthorizedRequest), null)
const venueRequest = await requestUsdc(1_000_000, venueUsdc, true)
for (const action of [
  { kind: 'SetSpenderLimit', member: spender, cap: 3_000_000n },
  { kind: 'SetSpenderLimit', member: member.toBase58(), cap: 3_000_000n },
  { kind: 'ApproveWithdrawal', request: venueRequest },
]) {
  await send(build(await snapshot(), { kind: 'create', action }))
}
state = await snapshot()
// Also propose UninstallAutomation on reward installation
await send(build(state, { kind: 'create', action: { kind: 'UninstallAutomation', installation: rewardPrep.installation.toBase58() } }))

await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
// A spending installation cannot substitute for a voter Member account.
const invalidVote = build(state, {
  kind: 'vote', proposal: state.proposals.find(p => p.action.kind === 'SetSpenderLimit'), approve: true,
})
invalidVote.instructions[0].keys[3].pubkey = bookingPrep.installation
await assert.rejects(send(invalidVote), /AccountDiscriminatorMismatch/)
for (const p of state.proposals.filter(p => p.state !== 'Executed')) {
  await send(build(state, { kind: 'vote', proposal: p, approve: true }))
  const afterVote = await snapshot()
  const updated = afterVote.proposals.find(item => item.address === p.address)
  if (['SetSpenderLimit', 'ApproveWithdrawal'].includes(p.action.kind)) {
    await comfi.methods.testFinalizeProposal().accounts({ pool, proposal: new PublicKey(p.address) }).rpc()
  } else {
    await send(build(afterVote, { kind: 'finalize', proposal: updated }))
  }
  state = await snapshot()
}
await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
// The member's approved proposal must not authorize an automation.
const limitFor = address => state.proposals.find(p => p.action.kind === 'SetSpenderLimit' && p.action.member === address)
const mismatchedGrant = build(state, { kind: 'execute', proposal: limitFor(spender) })
mismatchedGrant.instructions[0].keys[2].pubkey = new PublicKey(limitFor(member.toBase58()).address)
await assert.rejects(send(mismatchedGrant), /ProposalTargetMismatch/)
assert.equal(await connection.getAccountInfo(mismatchedGrant.instructions[0].keys[6].pubkey), null)
for (const p of state.proposals.filter(p => p.state === 'Executable').reverse()) {
  await send(build(state, { kind: 'execute', proposal: p }))
}

onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
onChainRewardDeployer = await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)
assert.equal(onChainBookingDeployer.totalSettledOperations.toNumber(), 2)
assert.equal(onChainRewardDeployer.activeInstallations.toNumber(), 0)

const finalInstallations = await fetchPoolInstallations(connection, comfiKey, pool)
assert.equal(finalInstallations.find(i => i.address === rewardPrep.installation.toBase58())?.status, 'Uninstalled')
vaultState = await fetchPoolAutomationVault(connection, comfiKey, pool)
assert.equal(vaultState.creditedLamports, 70_000_000n)
assert.equal(vaultState.unsolicitedLamports, 5_000_000n)

assert.equal(await balance(venueUsdc), 1_000_000n)
const spendTx = async request => build(await snapshot(), { kind: 'spend', request })
// Exercise an independent member cap against the same treasury.
const { nextRequestId } = await comfi.account.pool.fetch(pool)
const [memberRequest] = PublicKey.findProgramAddressSync(
  [Buffer.from('request'), pool.toBuffer(), nextRequestId.toArrayLike(Buffer, 'le', 8)], comfiKey,
)
await comfi.methods.requestWithdrawal({
  recipient: creatorUsdc, amount: new BN(3_000_000), justificationHash: [...sha256('member')], requiresProposal: false,
}).accounts({
  memberWallet: creator.publicKey, pool, member, request: memberRequest, systemProgram: SystemProgram.programId,
}).rpc()
const memberBefore = await balance(creatorUsdc)
await send(await spendTx(memberRequest.toBase58()))
assert.equal(await balance(creatorUsdc), memberBefore + 3_000_000n)

const wrongRecipient = await requestUsdc(1, venueUsdc)
await assert.rejects(send(await spendTx(wrongRecipient)), /Unauthorized/)
const vault = new PublicKey(initial.pool.vault)
const before = await balance(vault)
const first = await requestUsdc(2_000_000, automationUsdc)
const beforeFirst = await snapshot()
await send(build(beforeFirst, { kind: 'spend', request: first }))
const excess = await requestUsdc(1_000_001, automationUsdc)
const rejected = await spendTx(excess)
await assert.rejects(send(rejected), /SpendLimitExceeded/)
assert.equal(await balance(automationUsdc), 2_000_000n)
assert.equal(await balance(vault), before - 2_000_000n)
await send(await spendTx(await requestUsdc(1_000_000, automationUsdc)))
assert.equal(await balance(automationUsdc), 3_000_000n)
assert.equal(await balance(vault), before - 3_000_000n)
await assert.rejects(spendTx(first), /not pending a capped spend/)
await assert.rejects(send(build(beforeFirst, { kind: 'spend', request: first })), /RequestNotPending/)
const paid = await snapshot()
assert.equal(paid.members.length, initial.members.length)
assert.equal(paid.withdrawals.find(r => r.address === first).status, 'Spent')
assert.equal(paid.withdrawals.find(r => r.address === excess).status, 'Pending')
assert.ok(!paid.members.some(m => m.wallet === booking.instanceAuthority))
await topUpCreator(10_000_000)
await rollCycle()
// A previous cycle's authorization cannot fund a new withdrawal.
const stale = await spendTx(excess)
stale.instructions[0].keys[8] = rejected.instructions[0].keys[8]
await assert.rejects(send(stale), /InvalidSpendCycle/)
console.log('Verified non-voting automation, USDC treasury approval, independent member and automation caps, replay rejection, wrong-recipient and over-limit rejection, and cycle expiry.')
console.log('Verified ADR 0007 AutomationDeployer, per-pool Automation instances, parent-deployer interaction, SOL vault pull settlement, automation-originated InvokeAutomation, and UninstallAutomation on localnet.')
