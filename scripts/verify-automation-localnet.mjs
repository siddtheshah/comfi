import { runRollover, rolloverProgressAddress } from '../apps/shared/rollover-inventory.ts'
import { rolloverOperator } from '../apps/shared/rollover-operator.ts'
import { saveGenesis } from './release-genesis.mjs'
import { addresses } from '../apps/shared/rollover-state.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { getOrCreateAssociatedTokenAccount, getAccount } from '@solana/spl-token'
const { AnchorProvider, Program, Wallet } = anchor
import {
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js'
import {
  buildDeployProviderInstanceInstruction,
  buildPrepareInstallationInstruction,
  buildStageAutomationSpecInstruction,
  deriveProposalSpecPda,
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
import {
  automationSpenderId,
  buildGovernanceTransaction,
  deriveAta,
  encodeAction,
  fetchGovernance,
} from '../apps/web/src/governance.ts'
import {
  TOKEN_PROGRAM_ID,
  buildBookingCommitmentMessage,
  buildReceiptCommitmentMessage,
  createSignedEd25519Instruction,
  deriveReceiptClaimPda,
  deriveSlotBookingPda,
  reconcileAndExecuteWorkItem,
  runProviderKeeperPass,
} from './automation-keeper.mjs'

// Both scenarios resume on a synthetic genesis created by the isolated runner.
const stage = Number(process.env.COMFI_RELEASE_STAGE)
assert([0, 1].includes(stage) && process.env.COMFI_LOCALNET_STATE_DIR,
  'Run bash scripts/adr11-localnet.sh automation [--provider-failure].')
const rpc = new URL(process.env.COMFI_LOCALNET_RPC)
assert.ok(['127.0.0.1', 'localhost'].includes(rpc.hostname), 'Automation verification requires localnet.')
const fixture = resolve(process.env.COMFI_LOCALNET_STATE_DIR)
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const { pool: poolAddress, programId, mint: mintAddress } = await readJson(
  resolve(fixture, 'localnet.json'),
)
const creator = Keypair.fromSecretKey(Uint8Array.from(await readJson(resolve(fixture, 'creator.json'))))
const connection = new Connection(rpc.toString(), 'confirmed')
const pool = new PublicKey(poolAddress)
const comfiKey = new PublicKey(programId)
const providerKey = new PublicKey(REFERENCE_AUTOMATIONS_PROGRAM_ID)
const mint = new PublicKey(mintAddress)
const provider = new AnchorProvider(connection, new Wallet(creator), { commitment: 'confirmed' })
const comfi = new Program(await readJson('target/idl/comfi.json'), provider)
const refProvider = new Program(await readJson('target/idl/reference_automations.json'), provider)
assert.ok(comfi.programId.equals(comfiKey), 'Localnet fixture and ComFi IDL must select the same program.')
assert.ok(refProvider.programId.equals(providerKey), 'Reference automations IDL must select the provider program.')

const [member] = PublicKey.findProgramAddressSync(
  [Buffer.from('member'), pool.toBuffer(), creator.publicKey.toBuffer()],
  comfiKey,
)
const [globalPda] = PublicKey.findProgramAddressSync([Buffer.from('global')], comfiKey)
const snapshot = () => fetchGovernance(connection, programId, poolAddress)
const build = (state, action) => buildGovernanceTransaction(programId, creator.publicKey.toBase58(), state, action)
const send = (tx, signers = []) => provider.sendAndConfirm(tx, signers)
const sendAs = (payer, tx, extraSigners = []) =>
  sendAndConfirmTransaction(connection, tx, [payer, ...extraSigners], {
    commitment: 'confirmed',
    preflightCommitment: 'confirmed',
  })
const sha256 = text => createHash('sha256').update(text).digest()
const solBalance = address => connection.getBalance(address, 'confirmed')
const usdcBalance = async address => (await getAccount(connection, address, 'confirmed')).amount
const usdcAccount = async owner => (await getOrCreateAssociatedTokenAccount(
  connection, creator, mint, owner, true, 'confirmed',
)).address
const fundSol = async (recipient, lamports) => {
  await send(new Transaction().add(SystemProgram.transfer({
    fromPubkey: creator.publicKey,
    toPubkey: recipient,
    lamports,
  })))
}

const operator = rolloverOperator(comfi, pool, creator)
const progress = rolloverProgressAddress(comfiKey, pool)
const initial = await snapshot()
const creatorUsdc = deriveAta(creator.publicKey, mint)
const rollCycle = async () => {
  const poolSolBefore = await solBalance(pool)
  const poolState = await comfi.account.pool.fetch(pool)
  const result = await runRollover(comfi, pool, poolState, creator, { testing: true })
  assert.deepEqual(result.errors, [])
  assert(result.published)
  assert.equal(await solBalance(pool), poolSolBefore, 'roll_cycle must never debit pool SOL')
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
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc()

const derive = addresses(comfiKey, pool)
const testProviderFailure = process.argv.includes('--provider-failure')
const seedKeys = [creator.publicKey, mint, creatorUsdc, new PublicKey(initial.pool.vault)]

if (stage && testProviderFailure) {
  const original = derive('proposal', new BN(0))
  await rollCycle()
  const previous = await comfi.account.proposal.fetch(original)
  assert.deepEqual(previous.state, { failed: {} })
  assert.deepEqual(previous.terms.runtime.reason, { windowElapsed: {} })
  for (const [id, operations] of [[0, 0], [1, 1]]) {
    const receipt = derive('receipt', previous.terms.runtime.transition, new BN(id))
    assert.equal((await comfi.account.executionReceipt.fetch(receipt)).operations.toNumber(), operations)
  }
  assert.equal(previous.terms.runtime.successorDue.toNumber(), 3)
  const completed = await comfi.account.rolloverProgress.fetch(progress)
  assert.equal(completed.lastCompletedOperations.toNumber(), 3) // Cycle, member and unrelated install.
  assert.equal((await snapshot()).pool.currentCycle, 3n)
  await operator.successor(original)
  await assert.rejects(operator.successor(original), /Successor is not due/)
  const next = derive('proposal', new BN(2))
  const fresh = await comfi.account.proposal.fetch(next)
  assert.equal(fresh.terms.runtime.predecessor.toNumber(), 0)
  assert.deepEqual(fresh.action, previous.action)
  assert.equal(fresh.yesVotes + fresh.noVotes, 0)
  assert.equal(fresh.terms.runtime.firstEligible, null)
  if (fresh.state.queued) {
    await topUpCreator(10_000_000)
    await rollCycle()
  }
  const voting = await snapshot()
  await send(build(voting, { kind: 'vote', proposal: voting.proposals.find(p => p.address === next.toBase58()), approve: true }))
  assert.equal((await comfi.account.proposal.fetch(next)).yesVotes, 1)
  console.log('Verified isolated provider failures, independent install, expiry, publication and fresh successor vote.')
  process.exit(0)
}
if (stage) {
  await operator.ballotAction('finalize')
  assert.equal((await snapshot()).pool.metrics.isClosing, true)
  assert.equal((await comfi.account.rolloverProgress.fetch(progress)).active, false)
  console.log('Verified automation funding, permissionless cranks, revocation and independent closure ballot.')
  process.exit(0)
}

assert.ok(
  initial.pool.testingEnabled && initial.pool.currentCycle === 0n && initial.proposals.length === 0,
  'Bootstrap a fresh cycle-zero testing pool.',
)

const deployment = await inspectProgramDeployment(connection, providerKey)
// Distinct roles: member (`creator`), providers (`venueOperator`, `receiptReviewer`),
// provider keeper (`providerKeeper`), independent third-party cranker (`thirdPartyCranker`),
// and non-member recipient (`externalClaimant`).
const venueOperator = Keypair.generate()
const receiptReviewer = Keypair.generate()
const providerKeeper = Keypair.generate()
const thirdPartyCranker = Keypair.generate()
const externalClaimant = Keypair.generate()
const attacker = Keypair.generate()

await fundSol(providerKeeper.publicKey, 100_000_000)
await fundSol(thirdPartyCranker.publicKey, 100_000_000)

const [bookingSpec, rewardSpec] = sampleDeployers.map(sample =>
  prepareDeployerSpec({ ...sample, title: `${sample.title} · Pool ${initial.pool.id}` }),
)
const bookingConfig = automationDeployers.get(bookingSpec.typeId).defaultConfig()
const rewardConfig = automationDeployers.get(rewardSpec.typeId).defaultConfig()
const bookingPoolConfigBytes = testProviderFailure
  ? Buffer.from('invalid-provider-config')
  : automationDeployers.encodeConfig(bookingSpec.typeId, bookingConfig)
const rewardPoolConfigBytes = automationDeployers.encodeConfig(rewardSpec.typeId, rewardConfig)

// 1. Deploy two provider AutomationDeployer factories (listed booking, unlisted receipt rewards)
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

// 2. Deploy per-pool Automation instances & prepare ComFi links
const bookingDeployInst = buildDeployProviderInstanceInstruction(
  providerKey, comfiKey, creator.publicKey, bookingPub.deployerAddress, pool,
)
const rewardDeployInst = buildDeployProviderInstanceInstruction(
  providerKey, comfiKey, creator.publicKey, rewardPub.deployerAddress, pool,
)
const bookingPrep = buildPrepareInstallationInstruction(
  comfiKey, creator.publicKey, pool, bookingPub.deployerAddress, providerKey, providerKey,
  deployment.programData, bookingDeployInst.instance,
)
const rewardPrep = buildPrepareInstallationInstruction(
  comfiKey, creator.publicKey, pool, rewardPub.deployerAddress, providerKey, providerKey,
  deployment.programData, rewardDeployInst.instance,
)

await send(new Transaction().add(bookingDeployInst.instruction, bookingPrep.instruction))
await send(new Transaction().add(rewardDeployInst.instruction, rewardPrep.instruction))

// Verify parent deployer tracked deployed_instances = 1, active_installations = 0 (zero treasury access!)
let onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
assert.equal(onChainBookingDeployer.deployedInstances.toNumber(), 1)
assert.equal(onChainBookingDeployer.activeInstallations.toNumber(), 0)

// 3. Stage & propose both InstallAutomation proposals WITHOUT any SOL vault or SOL allowance
let state = await snapshot()
const bookingInstallSpec = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'Install',
  installation: bookingPrep.installation.toBase58(),
  expectedGeneration: 0n,
  expectedConfigRevision: 0n,
  approvedDeploymentSlot: deployment.deployedSlot,
  expiresAt: 0n,
  updateConfig: true,
  configBytes: bookingPoolConfigBytes,
  governance: {
    voteThreshold: 6667,
    timelockSeconds: 0n,
    deadlineCycles: 1n,
    executionMode: 'threshold_met',
    maxPendingProposals: 1,
    proposalRentPayer: creator.publicKey.toBase58(),
  },
  calls: [],
})
await send(
  new Transaction().add(
    bookingInstallSpec.instruction,
    ...build(state, {
      kind: 'create',
      policy: { blocking: false, deferCycles: null, reproposeAfter: 1 },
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
  governance: {
    voteThreshold: 6667,
    timelockSeconds: 0n,
    deadlineCycles: 1n,
    executionMode: 'threshold_met',
    maxPendingProposals: 1,
    proposalRentPayer: creator.publicKey.toBase58(),
  },
  calls: [],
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

// Negative check: referencing a missing installation fails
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

// 4. Finalize in cycle 1. The one-cycle delay makes both installs due at the end of cycle 2.
await rollCycle()
state = await snapshot()
assert.equal(state.proposals.length, 2)
for (const p of state.proposals) {
  await send(build(state, { kind: 'vote', proposal: p, approve: true }))
  await comfi.methods.testFinalizeProposal().accounts({ pool, proposal: new PublicKey(p.address) }).rpc()
}
await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
assert(state.proposals.every(p => p.state === 'Executable'))
await topUpCreator(10_000_000)
if (testProviderFailure) {
  const current = await comfi.account.pool.fetch(pool)
  const failed = derive('proposal', new BN(0))
  let expiry
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runRollover(comfi, pool, current, creator, { testing: true })
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /InvalidConfiguration/)
    assert(result.waiting && !result.published)
    const interrupted = await comfi.account.rolloverProgress.fetch(progress)
    assert.deepEqual(interrupted.phase, { effects: {} })
    assert(interrupted.workCursor.isZero() && interrupted.pendingOperations.isZero())
    assert(interrupted.failedRequests.isZero() && interrupted.nextFailure === null)
    const pending = await comfi.account.proposal.fetch(failed)
    assert.deepEqual(pending.state, { executable: {} })
    const runtime = pending.terms.runtime
    expiry ??= runtime.expiry
    assert(runtime.expiry.eq(expiry))
    assert.deepEqual(runtime.disposition, { pending: {} })
    assert.equal(runtime.successorDue, null)
    const unchanged = await snapshot()
    assert.equal(unchanged.pool.currentCycle, 2n)
    assert.equal(unchanged.installations.find(i => i.address === bookingPrep.installation.toBase58()).status, 'Prepared')
    assert.equal(unchanged.installations.find(i => i.address === rewardPrep.installation.toBase58()).status, 'Active')
    assert.equal((await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)).activeInstallations.toNumber(), 1)
  }
  // Advance the shared execution window consistently across both receipt copies.
  const control = derive('control')
  const { transition, boundary } = await comfi.account.control.fetch(control)
  const elapsed = boundary.sub(new BN(Math.floor(Date.now() / 1000) - 5000))
  const edits = [
    [pool, 'pool', p => { p.cycleStartedAt = p.cycleStartedAt.sub(elapsed) }],
    [control, 'control', c => {
      c.boundary = c.boundary.sub(elapsed)
      c.cutoff = c.cutoff.sub(elapsed)
    }],
    [progress, 'rolloverProgress', p => { p.cutoff = p.cutoff.sub(elapsed) }],
  ]
  for (const id of [new BN(0), new BN(1)]) {
    edits.push([derive('proposal', id), 'proposal', p => {
      p.executableAfter = p.executableAfter.sub(elapsed)
      p.deadline = p.deadline.sub(elapsed)
      p.terms.runtime.expiry = p.terms.runtime.expiry.sub(elapsed)
    }])
    edits.push([derive('receipt', transition, id), 'executionReceipt', r => { r.expiry = r.expiry.sub(elapsed) }])
  }
  const accounts = await connection.getProgramAccounts(providerKey)
  await saveGenesis(comfi, [...seedKeys, ...accounts.map(a => a.pubkey)], edits)
  process.exit(0)
}
await rollCycle()
state = await snapshot()
assert(state.proposals.every(p => p.state === 'Executed'))


onChainBookingDeployer = await refProvider.account.automationDeployer.fetch(bookingPub.deployerAddress)
let onChainRewardDeployer = await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)
assert.equal(onChainBookingDeployer.activeInstallations.toNumber(), 1)
assert.equal(onChainRewardDeployer.activeInstallations.toNumber(), 1)

const activeInstallations = await fetchPoolInstallations(connection, comfiKey, pool)
assert.equal(activeInstallations.length, 2)
assert.ok(activeInstallations.every(inst => inst.status === 'Active' && inst.generation === 1n))

// Neither automation instance authority holds any SOL!
assert.equal(await solBalance(bookingDeployInst.instanceAuthority), 0)
assert.equal(await solBalance(rewardDeployInst.instanceAuthority), 0)

// 5. Fund automation instances in USDC through pool governance (SetSpenderLimit) + direct merchant ApproveWithdrawal
state = await snapshot()
const bookingInstRecord = state.installations.find(i => i.address === bookingPrep.installation.toBase58())
const rewardInstRecord = state.installations.find(i => i.address === rewardPrep.installation.toBase58())
const bookingSpender = automationSpenderId(programId, bookingInstRecord)
const rewardSpender = automationSpenderId(programId, rewardInstRecord)

const bookingInstanceUsdc = await usdcAccount(bookingDeployInst.instanceAuthority)
const rewardInstanceUsdc = await usdcAccount(rewardDeployInst.instanceAuthority)
const venueUsdc = await usdcAccount(venueOperator.publicKey)
const claimantUsdc = await usdcAccount(externalClaimant.publicKey)
const keeperUsdc = await usdcAccount(providerKeeper.publicKey)
const thirdPartyCrankerUsdc = await usdcAccount(thirdPartyCranker.publicKey)

const requestPoolUsdc = async ({
  deployerAddress,
  instance,
  instanceAuthority,
  installation,
  expectedSpender,
  operator,
  amount,
  recipient,
  requiresProposal = false,
  payer = providerKeeper,
}) => {
  const { nextRequestId } = await comfi.account.pool.fetch(pool)
  const [request] = PublicKey.findProgramAddressSync(
    [Buffer.from('request'), pool.toBuffer(), nextRequestId.toArrayLike(Buffer, 'le', 8)],
    comfiKey,
  )
  const ix = await refProvider.methods
    .requestPoolUsdc(recipient, new BN(amount), [...sha256('automation-funding')], requiresProposal)
    .accounts({
      payer: payer.publicKey,
      serviceAuthority: operator.publicKey,
      parentDeployer: deployerAddress,
      automation: instance,
      instanceAuthority,
      comfiProgram: comfiKey,
      pool,
      installation,
      implementationProgram: providerKey,
      implementationProgramData: deployment.programData,
      request,
      systemProgram: SystemProgram.programId,
    })
    .instruction()
  await sendAs(payer, new Transaction().add(ix), [operator])
  assert.equal((await comfi.account.withdrawalRequest.fetch(request)).requester.toBase58(), expectedSpender)
  return request.toBase58()
}

// Negative checks on funding requests
const reqIdBefore = (await comfi.account.pool.fetch(pool)).nextRequestId
await assert.rejects(
  requestPoolUsdc({
    deployerAddress: bookingPub.deployerAddress,
    instance: bookingDeployInst.instance,
    instanceAuthority: bookingDeployInst.instanceAuthority,
    installation: bookingPrep.installation,
    expectedSpender: bookingSpender,
    operator: venueOperator,
    amount: 0,
    recipient: bookingInstanceUsdc,
  }),
  /InvalidAmount/,
)
await assert.rejects(
  requestPoolUsdc({
    deployerAddress: bookingPub.deployerAddress,
    instance: bookingDeployInst.instance,
    instanceAuthority: bookingDeployInst.instanceAuthority,
    installation: bookingPrep.installation,
    expectedSpender: bookingSpender,
    operator: receiptReviewer,
    amount: 1_000_000,
    recipient: bookingInstanceUsdc,
  }),
  /UnauthorizedServiceAuthority/,
)
const [unauthorizedRequest] = PublicKey.findProgramAddressSync(
  [Buffer.from('request'), pool.toBuffer(), reqIdBefore.toArrayLike(Buffer, 'le', 8)],
  comfiKey,
)
await assert.rejects(
  comfi.methods
    .requestAutomationWithdrawal({
      recipient: bookingInstanceUsdc,
      amount: new BN(1),
      justificationHash: [...sha256('forged-authority')],
      requiresProposal: false,
    })
    .accountsStrict({
      payer: creator.publicKey,
      instanceAuthority: creator.publicKey,
      pool,
      installation: bookingPrep.installation,
      implementationProgram: providerKey,
      implementationProgramData: deployment.programData,
      request: unauthorizedRequest,
      systemProgram: SystemProgram.programId,
    })
    .rpc(),
  /Unauthorized/,
)
assert.ok((await comfi.account.pool.fetch(pool)).nextRequestId.eq(reqIdBefore))

// Direct merchant request (requiresProposal = true) stays distinct from instance funding
const directMerchantRequest = await requestPoolUsdc({
  deployerAddress: bookingPub.deployerAddress,
  instance: bookingDeployInst.instance,
  instanceAuthority: bookingDeployInst.instanceAuthority,
  installation: bookingPrep.installation,
  expectedSpender: bookingSpender,
  operator: venueOperator,
  amount: 500_000,
  recipient: venueUsdc,
  requiresProposal: true,
})

// Also submit an automation-originated InvokeAutomation proposal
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
  governance: null,
  calls: [{
    instructionData: Buffer.concat([recordCallDisc, callTag]),
    accounts: [
      { pubkey: bookingDeployInst.instance.toBase58(), isWritable: true },
      { pubkey: bookingPub.deployerAddress.toBase58(), isWritable: true },
    ],
  }],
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

// Propose cycle USDC spender limits for booking (5.0 USDC), reward (3.0 USDC), member (2.0 USDC), and direct merchant approval
for (const action of [
  { kind: 'SetSpenderLimit', member: bookingSpender, cap: 5_000_000n },
  { kind: 'SetSpenderLimit', member: rewardSpender, cap: 3_000_000n },
  { kind: 'SetSpenderLimit', member: member.toBase58(), cap: 2_000_000n },
  { kind: 'ApproveWithdrawal', request: directMerchantRequest },
]) {
  await send(build(await snapshot(), { kind: 'create', action }))
}

await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
// Verify an automation installation cannot substitute for a voting Member account
const invalidVote = build(state, {
  kind: 'vote',
  proposal: state.proposals.find(p => p.action.kind === 'SetSpenderLimit'),
  approve: true,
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
const merchantApproval = state.proposals.find(p => p.action.kind === 'ApproveWithdrawal')
assert.throws(() => build(state, { kind: 'execute', proposal: merchantApproval }), /only at rollover/)
await assert.rejects(comfi.methods.spendAutomation().accounts({
  executor: creator.publicKey, global: globalPda, pool, executorMember: member,
  request: new PublicKey(directMerchantRequest), installation: bookingPrep.installation,
  implementationProgram: providerKey, implementationProgramData: deployment.programData,
  spenderCycle: null, vault: new PublicKey(state.pool.vault), recipientUsdc: venueUsdc,
  proposal: new PublicKey(merchantApproval.address),
}).rpc(), /RolloverPaymentRequired/)
await topUpCreator(10_000_000)
await rollCycle()
state = await snapshot()
assert.equal(state.pool.metrics.withdrawalReserve, 500_000n)
assert.equal(await usdcBalance(venueUsdc), 0n)
const merchant = state.withdrawals.find(r => r.address === directMerchantRequest)
assert.equal(merchant.status, 'Outstanding')
await operator.settle(new BN(merchant.liabilityIndex.toString()))
state = await snapshot()
assert.equal(state.pool.metrics.withdrawalReserve, 0n)
assert.equal(state.proposals.find(p => p.address === merchantApproval.address).state, 'Executed')
assert.equal(state.withdrawals.find(r => r.address === directMerchantRequest).status, 'Spent')
assert.equal(state.proposals.find(p => p.action.kind === 'InvokeAutomation').state, 'Executed')
const invoked = await refProvider.account.automation.fetch(bookingDeployInst.instance)
assert.deepEqual(Buffer.from(invoked.lastOperationTag), callTag)
assert.equal(invoked.executedCount.toNumber(), 1)
assert.equal(state.proposals.filter(p => p.action.kind === 'SetSpenderLimit' && p.state === 'Executed').length, 3)
// Cycle, creator, invoke, three limits and one accepted payment.
assert.equal((await comfi.account.rolloverProgress.fetch(progress)).lastCompletedOperations.toNumber(), 7)
assert.equal((await snapshot()).pool.metrics.withdrawalReserve, 0n)

// Direct merchant payment settled cleanly to venueUsdc without funding bookingInstanceUsdc
assert.equal(await usdcBalance(venueUsdc), 500_000n)
assert.equal(await usdcBalance(bookingInstanceUsdc), 0n)

// Wrong destination for capped spend (direct merchant without proposal) is rejected!
const spendTx = async request => build(await snapshot(), { kind: 'spend', request })
// Exercise on-chain errors even when the client rejects an insufficient cap.
async function invalidBookingSpend(request) {
  const cycle = (await comfi.account.pool.fetch(pool)).currentCycle
  const [spenderCycle] = PublicKey.findProgramAddressSync([
    Buffer.from('cycle'), pool.toBuffer(), new PublicKey(bookingSpender).toBuffer(), cycle.toArrayLike(Buffer, 'le', 8),
  ], comfiKey)
  return comfi.methods.spendAutomation().accounts({
    executor: creator.publicKey, global: globalPda, pool, executorMember: member,
    request: new PublicKey(request), installation: bookingPrep.installation,
    implementationProgram: providerKey, implementationProgramData: deployment.programData,
    spenderCycle, vault: new PublicKey(state.pool.vault), recipientUsdc: bookingInstanceUsdc, proposal: null,
  }).rpc()
}
const wrongDestinationReq = await requestPoolUsdc({
  deployerAddress: bookingPub.deployerAddress,
  instance: bookingDeployInst.instance,
  instanceAuthority: bookingDeployInst.instanceAuthority,
  installation: bookingPrep.installation,
  expectedSpender: bookingSpender,
  operator: venueOperator,
  amount: 100_000,
  recipient: venueUsdc,
})
await assert.rejects(send(await spendTx(wrongDestinationReq)), /Unauthorized/)

// 6. Test underfunded rollback BEFORE funding booking instance, then fund via member settlement
const chainTime = async () => BigInt(await connection.getBlockTime(await connection.getSlot('confirmed')))
const now0 = await chainTime()
const slot1 = 202650n
const slot1Due = now0 - 30n
const slot1Cutoff = now0 + 3600n

const buildBookingCrankTx = async ({
  cranker,
  crankerUsdc,
  signer = venueOperator,
  slotKey,
  dueAt,
  cutoffAt,
  venueDest = venueUsdc,
  claimReward = true,
  priceOverride = BigInt(bookingConfig.priceUsdcAtomic),
  rewardOverride = BigInt(bookingConfig.callerRewardUsdcAtomic),
}) => {
  const commitment = buildBookingCommitmentMessage({
    programId: providerKey,
    parentDeployer: bookingPub.deployerAddress,
    automation: bookingDeployInst.instance,
    slotKey,
    dueAt,
    cutoffAt,
    venueUsdc: venueDest,
    priceUsdc: priceOverride,
    callerRewardUsdc: rewardOverride,
  })
  const edIx = createSignedEd25519Instruction(signer, commitment)
  const slotBooking = deriveSlotBookingPda(providerKey, bookingPub.deployerAddress, slotKey)
  const crankIx = await refProvider.methods
    .crankWeeklyBooking(new BN(slotKey.toString()), new BN(dueAt.toString()), new BN(cutoffAt.toString()), claimReward)
    .accounts({
      cranker: cranker.publicKey,
      automation: bookingDeployInst.instance,
      parentDeployer: bookingPub.deployerAddress,
      slotBooking,
      instanceAuthority: bookingDeployInst.instanceAuthority,
      instanceUsdc: bookingInstanceUsdc,
      venueUsdc: venueDest,
      crankerUsdc,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction()
  return { tx: new Transaction().add(edIx, crankIx), slotBooking, edIx }
}

// Underfunded booking fails atomically with rollback (zero record created, zero transfers)
const underfundedBooking = await buildBookingCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  slotKey: slot1,
  dueAt: slot1Due,
  cutoffAt: slot1Cutoff,
})
await assert.rejects(sendAs(thirdPartyCranker, underfundedBooking.tx), /InsufficientInstanceFunds/)
assert.equal(await connection.getAccountInfo(underfundedBooking.slotBooking), null)

// Fund booking instance with 4.2 USDC (2 bookings x (2.0 + 0.1)) and test cap exhaustion (5.0 cap -> 4.2 + 0.9 fails!)
const bookingFundReq = await requestPoolUsdc({
  deployerAddress: bookingPub.deployerAddress,
  instance: bookingDeployInst.instance,
  instanceAuthority: bookingDeployInst.instanceAuthority,
  installation: bookingPrep.installation,
  expectedSpender: bookingSpender,
  operator: venueOperator,
  amount: 4_200_000,
  recipient: bookingInstanceUsdc,
})
await send(await spendTx(bookingFundReq))
assert.equal(await usdcBalance(bookingInstanceUsdc), 4_200_000n)

const overCapReq = await requestPoolUsdc({
  deployerAddress: bookingPub.deployerAddress,
  instance: bookingDeployInst.instance,
  instanceAuthority: bookingDeployInst.instanceAuthority,
  installation: bookingPrep.installation,
  expectedSpender: bookingSpender,
  operator: venueOperator,
  amount: 800_001,
  recipient: bookingInstanceUsdc,
})
await assert.rejects(spendTx(overCapReq), /Insufficient remaining limit/)
await assert.rejects(invalidBookingSpend(overCapReq), /SpendLimitExceeded/)

// Fund reward instance with 2.2 USDC (2 claims: 1 paid crank 1.1 + 1 unpaid crank 1.0 + 0.1 spare)
const rewardFundReq = await requestPoolUsdc({
  deployerAddress: rewardPub.deployerAddress,
  instance: rewardDeployInst.instance,
  instanceAuthority: rewardDeployInst.instanceAuthority,
  installation: rewardPrep.installation,
  expectedSpender: rewardSpender,
  operator: receiptReviewer,
  amount: 2_200_000,
  recipient: rewardInstanceUsdc,
})
await send(await spendTx(rewardFundReq))
assert.equal(await usdcBalance(rewardInstanceUsdc), 2_200_000n)

// 7. Permissionless booking cranks: early, expired, forged, independent cranker, competing keeper, provider recovery
const earlyBooking = await buildBookingCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  slotKey: slot1,
  dueAt: now0 + 600n,
  cutoffAt: now0 + 3600n,
})
await assert.rejects(sendAs(thirdPartyCranker, earlyBooking.tx), /OperationNotDue/)

const expiredBooking = await buildBookingCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  slotKey: slot1,
  dueAt: now0 - 600n,
  cutoffAt: now0 - 10n,
})
await assert.rejects(sendAs(thirdPartyCranker, expiredBooking.tx), /OperationExpired/)

const forgedBooking = await buildBookingCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  signer: attacker,
  slotKey: slot1,
  dueAt: slot1Due,
  cutoffAt: slot1Cutoff,
})
await assert.rejects(sendAs(thirdPartyCranker, forgedBooking.tx), /InvalidEvidenceSignature/)

// Independent third-party cranker executes slot1, paying SOL from its own wallet!
const poolVault = new PublicKey(initial.pool.vault)
const poolVaultBeforeExec = await usdcBalance(poolVault)
const poolSolBeforeExec = await solBalance(pool)
const crankerSolBefore = await solBalance(thirdPartyCranker.publicKey)
const validBooking1 = await buildBookingCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  slotKey: slot1,
  dueAt: slot1Due,
  cutoffAt: slot1Cutoff,
})
await sendAs(thirdPartyCranker, validBooking1.tx)
assert.ok(await solBalance(thirdPartyCranker.publicKey) < crankerSolBefore, 'Independent cranker fronts SOL')
assert.equal(await solBalance(pool), poolSolBeforeExec, 'No pool SOL debit during automation execution')
assert.equal(await usdcBalance(poolVault), poolVaultBeforeExec, 'No second pool USDC withdrawal during automation execution')
assert.equal(await solBalance(bookingDeployInst.instanceAuthority), 0, 'Automation instance authority holds zero SOL')
assert.equal(await usdcBalance(venueUsdc), 500_000n + 2_000_000n)
assert.equal(await usdcBalance(thirdPartyCrankerUsdc), 100_000n)
assert.equal(await usdcBalance(bookingInstanceUsdc), 2_100_000n)

// Competing keeper attempting the same slot1 fails cleanly with zero extra payout
const competingBooking = await buildBookingCrankTx({
  cranker: providerKeeper,
  crankerUsdc: keeperUsdc,
  slotKey: slot1,
  dueAt: slot1Due,
  cutoffAt: slot1Cutoff,
})
await assert.rejects(sendAs(providerKeeper, competingBooking.tx), /already in use/)
assert.equal(await usdcBalance(keeperUsdc), 0n)

// Provider keeper runs discovery/reconciliation pass:
// - slot1 (completed by independent cranker) -> reconciled & skipped
// - slot2 (missed deadline) -> emits alert
// - slot3 (due & funded) -> executed by providerKeeper who earns 0.1 USDC caller reward
const slot2 = 202651n
const slot3 = 202652n
const alerts = []
const makeBookingItem = (slotKey, dueAt, cutoffAt) => {
  const msg = buildBookingCommitmentMessage({
    programId: providerKey,
    parentDeployer: bookingPub.deployerAddress,
    automation: bookingDeployInst.instance,
    slotKey,
    dueAt,
    cutoffAt,
    venueUsdc,
    priceUsdc: BigInt(bookingConfig.priceUsdcAtomic),
    callerRewardUsdc: BigInt(bookingConfig.callerRewardUsdcAtomic),
  })
  return {
    kind: 'weekly_booking',
    parentDeployer: bookingPub.deployerAddress,
    automation: bookingDeployInst.instance,
    instanceAuthority: bookingDeployInst.instanceAuthority,
    instanceUsdc: bookingInstanceUsdc,
    venueUsdc,
    slotKey,
    dueAt,
    cutoffAt,
    priceUsdc: BigInt(bookingConfig.priceUsdcAtomic),
    callerRewardUsdc: BigInt(bookingConfig.callerRewardUsdcAtomic),
    ed25519Instruction: createSignedEd25519Instruction(venueOperator, msg),
  }
}
const pass = await runProviderKeeperPass({
  connection,
  providerProgram: refProvider,
  keeperKeypair: providerKeeper,
  keeperUsdc,
  nowSec: await chainTime(),
  onAlert: a => alerts.push(a),
  items: [
    makeBookingItem(slot1, slot1Due, slot1Cutoff),
    makeBookingItem(slot2, now0 - 600n, now0 - 5n),
    makeBookingItem(slot3, slot1Due, slot1Cutoff),
  ],
})
assert.equal(pass[0].outcome.status, 'already_completed')
assert.equal(pass[1].outcome.status, 'missed_deadline')
assert.equal(pass[2].outcome.status, 'executed')
assert.equal(alerts.length, 1)
assert.equal(await usdcBalance(venueUsdc), 500_000n + 4_000_000n)
assert.equal(await usdcBalance(keeperUsdc), 100_000n)
assert.equal(await usdcBalance(bookingInstanceUsdc), 0n)

// Reconciling an uncertain prior signature returns reconciled_completed without resending
const reconciled = await reconcileAndExecuteWorkItem({
  connection,
  providerProgram: refProvider,
  keeperKeypair: providerKeeper,
  keeperUsdc,
  item: makeBookingItem(slot3, slot1Due, slot1Cutoff),
  nowSec: await chainTime(),
  previousSignature: pass[2].outcome.signature,
})
assert.equal(reconciled.status, 'reconciled_completed')

// 8. Permissionless charity receipt reward cranks: forgery, redirection, eligibility, paid crank, duplicate, unpaid crank
const receipt1 = sha256('receipt-food-pantry-001')
const receipt2 = sha256('receipt-food-pantry-002')
const buildReceiptCrankTx = async ({
  cranker,
  crankerUsdc,
  signer = receiptReviewer,
  receiptHash,
  category = 'Food pantry supplies',
  receiptAmount = 3_000_000n,
  expiresAt = now0 + 3600n,
  signedClaimantOwner = externalClaimant.publicKey,
  signedClaimantUsdc = claimantUsdc,
  passedClaimantUsdc = claimantUsdc,
  claimReward = true,
}) => {
  const commitment = buildReceiptCommitmentMessage({
    programId: providerKey,
    parentDeployer: rewardPub.deployerAddress,
    automation: rewardDeployInst.instance,
    receiptHash,
    category,
    receiptAmountUsdc: receiptAmount,
    expiresAt,
    claimantOwner: signedClaimantOwner,
    claimantUsdc: signedClaimantUsdc,
    rewardUsdc: BigInt(rewardConfig.rewardUsdcAtomic),
    callerRewardUsdc: BigInt(rewardConfig.callerRewardUsdcAtomic),
  })
  const edIx = createSignedEd25519Instruction(signer, commitment)
  const claimRecord = deriveReceiptClaimPda(providerKey, rewardDeployInst.instance, receiptHash)
  const crankIx = await refProvider.methods
    .crankReceiptReward(
      [...receiptHash],
      category,
      new BN(receiptAmount.toString()),
      new BN(expiresAt.toString()),
      claimReward,
    )
    .accounts({
      cranker: cranker.publicKey,
      automation: rewardDeployInst.instance,
      parentDeployer: rewardPub.deployerAddress,
      claimRecord,
      instanceAuthority: rewardDeployInst.instanceAuthority,
      instanceUsdc: rewardInstanceUsdc,
      claimantUsdc: passedClaimantUsdc,
      crankerUsdc,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction()
  return { tx: new Transaction().add(edIx, crankIx), claimRecord }
}

// Redirecting claimant payout to an attacker account fails Ed25519 commitment verification
const attackerUsdc = await usdcAccount(attacker.publicKey)
const redirectedReceipt = await buildReceiptCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  receiptHash: receipt1,
  passedClaimantUsdc: attackerUsdc,
})
await assert.rejects(sendAs(thirdPartyCranker, redirectedReceipt.tx), /InvalidEvidenceSignature/)

// Forged reviewer signature rejected
const forgedReceipt = await buildReceiptCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  signer: attacker,
  receiptHash: receipt1,
})
await assert.rejects(sendAs(thirdPartyCranker, forgedReceipt.tx), /InvalidEvidenceSignature/)

// Ineligible receipt (below minimum) rejected
const lowReceipt = await buildReceiptCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  receiptHash: receipt1,
  receiptAmount: 1_000_000n,
})
await assert.rejects(sendAs(thirdPartyCranker, lowReceipt.tx), /IneligibleReceipt/)

// Independent cranker submits valid receipt1 -> pays externalClaimant 1.0 USDC + thirdPartyCranker 0.1 USDC
const validReceipt1 = await buildReceiptCrankTx({
  cranker: thirdPartyCranker,
  crankerUsdc: thirdPartyCrankerUsdc,
  receiptHash: receipt1,
})
await sendAs(thirdPartyCranker, validReceipt1.tx)
assert.equal(await usdcBalance(claimantUsdc), 1_000_000n)
assert.equal(await usdcBalance(thirdPartyCrankerUsdc), 200_000n)
assert.equal(await usdcBalance(poolVault), poolVaultBeforeExec, 'No pool withdrawal during receipt crank')
assert.equal(await solBalance(rewardDeployInst.instanceAuthority), 0, 'Reward automation authority holds zero SOL')

// Duplicate receipt rejected
await assert.rejects(sendAs(providerKeeper, (await buildReceiptCrankTx({
  cranker: providerKeeper,
  crankerUsdc: keeperUsdc,
  receiptHash: receipt1,
})).tx), /already in use/)

// Unpaid crank (`claimReward = false`, `crankerUsdc = null`) pays recipient only
const unpaidReceipt2 = await buildReceiptCrankTx({
  cranker: providerKeeper,
  crankerUsdc: null,
  receiptHash: receipt2,
  claimReward: false,
})
await sendAs(providerKeeper, unpaidReceipt2.tx)
assert.equal(await usdcBalance(claimantUsdc), 2_000_000n)
assert.equal(await usdcBalance(keeperUsdc), 100_000n)

// 9. Revoke authority after approval but before the first eligible payment.
const revokedRequest = await requestPoolUsdc({
  deployerAddress: rewardPub.deployerAddress,
  instance: rewardDeployInst.instance,
  instanceAuthority: rewardDeployInst.instanceAuthority,
  installation: rewardPrep.installation,
  expectedSpender: rewardSpender,
  operator: receiptReviewer,
  amount: 100_000,
  recipient: rewardInstanceUsdc,
  requiresProposal: true,
})
// Reconfiguration changes the edit revision bound by the spending limits.
// Schedule it after the budget so that the limits are still current at acceptance.
// Two independently approved configurations target the same revision. Only
// the first can execute after the invocation, even across separate batches.
const configure = await buildStageAutomationSpecInstruction(comfiKey, creator.publicKey, pool, {
  kind: 'Configure',
  installation: bookingPrep.installation.toBase58(),
  expectedGeneration: 1n,
  expectedConfigRevision: 1n,
  approvedDeploymentSlot: deployment.deployedSlot,
  expiresAt: 0n,
  updateConfig: true,
  configBytes: bookingPoolConfigBytes,
  governance: null,
  calls: [],
})
await send(new Transaction().add(configure.instruction))
for (let i = 0; i < 2; i++) {
  await send(build(await snapshot(), {
    kind: 'create',
    action: { kind: 'ConfigureAutomation', installation: bookingPrep.installation.toBase58(), specHashHex: configure.specHashHex },
  }))
}

// Vote on revocation one cycle before voting on the payment.
await send(build(await snapshot(), {
  kind: 'create', action: { kind: 'UninstallAutomation', installation: rewardPrep.installation.toBase58() },
}))
const fundedRoll = async () => {
  await topUpCreator(10_000_000)
  await rollCycle()
  state = await snapshot()
}
await fundedRoll()
for (const proposal of state.proposals.filter(p => p.action.kind === 'ConfigureAutomation')) {
  await send(build(state, { kind: 'vote', proposal, approve: true }))
  const voted = await snapshot()
  await send(build(voted, { kind: 'finalize', proposal: voted.proposals.find(p => p.address === proposal.address) }))
}
const uninstallProp = state.proposals.find(p => p.action.kind === 'UninstallAutomation')
await send(build(state, { kind: 'vote', proposal: uninstallProp, approve: true }))
await send(build(await snapshot(), { kind: 'create', action: { kind: 'ApproveWithdrawal', request: revokedRequest } }))
await fundedRoll()
const revokedApproval = state.proposals.find(p => p.action.kind === 'ApproveWithdrawal' && p.action.request === revokedRequest)
await send(build(state, { kind: 'vote', proposal: revokedApproval, approve: true }))
await comfi.methods.testFinalizeProposal().accounts({ pool, proposal: new PublicKey(revokedApproval.address) }).rpc()
await fundedRoll()
assert.equal(state.proposals.find(p => p.address === uninstallProp.address).state, 'Executed')
const configurations = state.proposals.filter(p => p.action.kind === 'ConfigureAutomation')
assert.deepEqual(configurations.map(p => p.state).sort(), ['Executed', 'Superseded'])
const configured = await refProvider.account.automation.fetch(bookingDeployInst.instance)
assert.equal(configured.configRevision.toNumber(), 2)
const finalInsts = await fetchPoolInstallations(connection, comfiKey, pool)
assert.equal(finalInsts.find(i => i.address === rewardPrep.installation.toBase58())?.status, 'Uninstalled')
onChainRewardDeployer = await refProvider.account.automationDeployer.fetch(rewardPub.deployerAddress)
// Rollover revokes the ComFi link without depending on the optional provider cleanup hook.
assert.equal(onChainRewardDeployer.activeInstallations.toNumber(), 1)

// Revoked automation cannot request further pool USDC
await assert.rejects(
  requestPoolUsdc({
    deployerAddress: rewardPub.deployerAddress,
    instance: rewardDeployInst.instance,
    instanceAuthority: rewardDeployInst.instanceAuthority,
    installation: rewardPrep.installation,
    expectedSpender: rewardSpender,
    operator: receiptReviewer,
    amount: 100_000,
    recipient: rewardInstanceUsdc,
  }),
  /InvalidAutomationInstallation/,
)

// Previous cycle's cap cannot settle new withdrawals on booking automation
const staleReq = await requestPoolUsdc({
  deployerAddress: bookingPub.deployerAddress,
  instance: bookingDeployInst.instance,
  instanceAuthority: bookingDeployInst.instanceAuthority,
  installation: bookingPrep.installation,
  expectedSpender: bookingSpender,
  operator: venueOperator,
  amount: 100_000,
  recipient: bookingInstanceUsdc,
})
await assert.rejects(spendTx(staleReq), /Insufficient remaining limit/)
await assert.rejects(invalidBookingSpend(staleReq), /AccountNotInitialized/)

const rewardBefore = await usdcBalance(rewardInstanceUsdc)
await topUpCreator(10_000_000)
await rollCycle()
assert.equal(await usdcBalance(rewardInstanceUsdc), rewardBefore)
const [outcome] = PublicKey.findProgramAddressSync(
  [Buffer.from('withdrawal-outcome'), new PublicKey(revokedApproval.address).toBuffer()], comfiKey,
)
const failure = await comfi.account.withdrawalOutcome.fetch(outcome)
assert.deepEqual(failure.reason, { budgetRejected: {} })
assert.equal(failure.successor, null)
assert.equal((await snapshot()).pool.metrics.withdrawalReserve, 0n)
await assert.rejects(operator.successor(new PublicKey(revokedApproval.address)), /StaleAutomationProposal/)

// Closure is independent of the rollover inventory. Move the ballot's deadline
// and its guard together, preserving its full duration and recorded votes.
await operator.ballotAction('open')
await operator.ballotAction('approve')
const { ballot } = await comfi.account.pool.fetch(pool)
const deadline = new BN(Math.floor(Date.now() / 1000) - 10)
await saveGenesis(comfi, seedKeys, [
  [pool, 'pool', p => { p.ballot.winningDeadline = deadline }],
  [derive('ballot', ballot.sequence), 'closureBallot', b => {
    b.openedAt = b.openedAt.sub(b.deadline.sub(deadline))
    b.deadline = deadline
  }],
])
