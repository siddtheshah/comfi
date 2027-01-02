// bash scripts/adr11-localnet.sh closure
// Reboot identical snapshots to compare transaction orders without waiting
// for a one-hour vote, a four-hour recovery window or a one-day notice.
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountInstruction, createMintToInstruction,
  getAssociatedTokenAddressSync, freezeAccount, thawAccount, createMint, createAssociatedTokenAccount,
} from '@solana/spl-token'
import { selectMemberImage } from '../extensions/comfi-mcp/src/rollover.ts'
import { prepareClosureClaims, reconcileClosureJournal } from '../apps/shared/closure-claims.ts'
import { prepareRollover, runRollover } from '../apps/shared/rollover-inventory.ts'
import { rolloverOperator } from '../apps/shared/rollover-operator.ts'
import { saveGenesis } from './release-genesis.mjs'
import { requireLocalnet } from './user-account/client.mjs'

const stage = Number(process.env.COMFI_RELEASE_STAGE)
const dir = process.env.COMFI_LOCALNET_STATE_DIR
const rpc = new Connection(requireLocalnet(process.argv[2]), 'confirmed')
const load = async path => JSON.parse(await readFile(path, 'utf8'))
const decode = key => Keypair.fromSecretKey(Uint8Array.from(key))
const admin = decode(await load(join(dir, 'administrator.json')))
const provider = new anchor.AnchorProvider(rpc, new anchor.Wallet(admin), {
  commitment: 'confirmed', preflightCommitment: 'confirmed',
})
const program = new anchor.Program(await load('target/idl/comfi.json'), provider)
const pda = (seed, ...keys) => PublicKey.findProgramAddressSync([
  Buffer.from(seed), ...keys.map(key => key instanceof PublicKey ? key.toBuffer() : new BN(key).toArrayLike(Buffer, 'le', 8)),
], program.programId)[0]
const global = pda('global')
const { usdcMint: mint, treasuryUsdc } = await program.account.globalConfig.fetch(global)
const ata = wallet => getAssociatedTokenAddressSync(mint, wallet.publicKey)
const balance = async key => BigInt((await rpc.getTokenAccountBalance(key)).value.amount)
const meta = (pubkey, isWritable = true) => ({ pubkey, isWritable, isSigner: false })
const units = n => new BN(n * 1_000_000)
// Distinguish a replay from a previously confirmed signature in the same slot.
const replayInstructions = replay => replay ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })] : []
const zeros = Array(32).fill(0)
const settings = {
  memberObligationAmount: units(10), voteThreshold: 5001, cycleDurationSeconds: new BN(86400),
  spenderLimitDeadlineCycles: new BN(1), withdrawalDeadlineCycles: new BN(1), configModificationDeadlineCycles: new BN(1),
  spenderLimitExecutionMode: { onDeadline: {} }, withdrawalExecutionMode: { onDeadline: {} },
  configModificationExecutionMode: { onDeadline: {} },
}
const keysFile = join(dir, 'closure-wallets.json')
const wallets = stage ? (await load(keysFile)).map(decode) : Array.from({ length: 4 }, () => Keypair.generate())
const [creator, peer, small, recipient] = wallets
const external = [admin.publicKey, treasuryUsdc, mint, ...wallets.flatMap(w => [w.publicKey, ata(w)])]
if (!stage) {
  await writeFile(keysFile, JSON.stringify(wallets.map(w => [...w.secretKey])), { mode: 0o600, flag: 'wx' })
  const tx = new Transaction()
  for (const w of wallets) {
    tx.add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: w.publicKey, lamports: 500_000_000 }),
      createAssociatedTokenAccountInstruction(admin.publicKey, ata(w), w.publicKey, mint))
    if (w !== recipient) tx.add(createMintToInstruction(mint, ata(w), admin.publicKey, 500_000_000n))
  }
  await provider.sendAndConfirm(tx)
}

function fixture(pool) {
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const member = w => pda('member', pool, w.publicKey)
  const control = pda('control', pool)
  const progress = pda('rollover', pool)
  const ballot = pda('ballot', pool, 1)
  const state = () => program.account.pool.fetch(pool)
  const guard = () => program.account.control.fetch(control)
  const read = () => program.account.rolloverProgress.fetch(progress)
  const checkpoint = async () => {
    const { owner, phase, transition, batch } = await guard()
    return { owner, phase, transition, batch, cycle: (await state()).currentCycle }
  }
  const step = (expected, keys, signer = admin) => program.methods.rollCycle(expected).accounts({
    pool, vault, progress, control, cranker: signer.publicKey, cycleElectorate: pda('cycle-electorate', pool, expected.cycle),
  }).remainingAccounts(keys.map(k => meta(k))).signers(signer === admin ? [] : [signer]).rpc()
  const recover = (expected, retry = false) => program.methods.recoverClosure(expected)
    .accounts({ pool, control, progress, cranker: admin.publicKey }).preInstructions(replayInstructions(retry)).rpc()
  const finalize = () => program.methods.finalizeClosureBallot().accounts({ pool, control, ballot, signer: admin.publicKey }).rpc()
  const deposit = (w = creator, amount = units(10)) => program.methods.deposit(amount).accounts({
    global, pool, vault, member: member(w), memberWallet: w.publicKey, sourceUsdc: ata(w),
  }).signers([w]).rpc()
  const propose = async (action, target) => {
    const proposal = pda('proposal', pool, (await state()).nextProposalId)
    await program.methods.createProposal(action).accounts({
      pool, proposal, proposer: member(creator), proposerWallet: creator.publicKey,
    }).remainingAccounts(target ? [meta(target, false)] : []).signers([creator]).rpc()
    return proposal
  }
  const vote = (proposal, w = creator) => program.methods.vote(true).accounts({
    pool, proposal, voter: member(w), voterWallet: w.publicKey, receipt: pda('vote', proposal, member(w)),
  }).signers([w]).rpc()
  const roll = async (chunkSize = 20) => {
    const result = await runRollover(program, pool, await state(), admin, { chunkSize })
    assert(result.published, result.errors.join('\n'))
  }
  const elect = async (nominator = creator) => {
    await rolloverOperator(program, pool, nominator).ballotAction('open')
    const opened = await program.account.closureBallot.fetch(ballot)
    assert(opened.nominator.equals(nominator.publicKey) && opened.yes.isZero() && opened.no.isZero())
    assert((await state()).ballot.winningDeadline.gtn(0))
  }
  const reconcile = () => reconcileClosureJournal(rpc, program.programId, pool, vault, tx => provider.sendAndConfirm(tx))
  const batch = (expected, keys, replay = false) => program.methods.reconcileClosure(expected).accounts({ pool, control, vault })
    .remainingAccounts(keys.map(key => meta(key))).preInstructions(replayInstructions(replay)).rpc()
  const tally = (...voters) => program.methods.tallyClosureClaims().accounts({ pool, vault, control })
    .remainingAccounts(voters.map(w => meta(member(w), false))).rpc()
  const claim = (w = creator, replay = false) => program.methods.claimClosureRefund().accounts({
    global, pool, control, vault, member: member(w), memberWallet: w.publicKey, memberUsdc: ata(w),
  }).preInstructions(replayInstructions(replay)).signers([w]).rpc()
  return { pool, vault, member, control, progress, ballot, state, guard, read, checkpoint, step,
    recover, finalize, deposit, propose, vote, roll, elect, reconcile, batch, tally, claim }
}

async function create(initial = 10) {
  const { nextPoolId } = await program.account.globalConfig.fetch(global)
  const f = fixture(pda('pool', nextPoolId))
  await program.methods.createPool({
    ...settings, memberCap: 3, minimumDeposit: units(1), initialDeposit: units(initial),
    enrollmentFee: units(1), votingPeriodSeconds: new BN(60), timelockSeconds: new BN(0),
    creatorAliasHash: zeros, creatorEncryptionPublicKey: zeros, testingEnabled: true,
    closureTiming: { cycles: new BN(1), notice: new BN(0) },
  }).accounts({
    global, pool: f.pool, vault: f.vault, usdcMint: mint, creator: creator.publicKey,
    creatorMember: f.member(creator), creatorUsdc: ata(creator), treasuryUsdc,
  }).signers([creator]).rpc()
  assert((await f.state()).testingEnabled)
  return f
}

// Move the ballot and cycle clock together for an active rollover. For an
// unstarted one, place its due date just before or after the winning deadline.
async function retime(f, { expired = false, notice = 0, active = false, owed = false, auto = false, age = 300 } = {}) {
  const now = await rpc.getBlockTime(await rpc.getSlot())
  assert(Number.isSafeInteger(now))
  const win = new BN(now - (expired ? 20000 : age))
  const shift = win.sub((await f.state()).ballot.winningDeadline)
  const edits = [
    [f.pool, 'pool', p => {
      p.cycleStartedAt = active ? p.cycleStartedAt.add(shift) : win.addn(owed ? -60 : 60).sub(p.cycleDurationSeconds)
      if (auto) {
        p.autoCloseCyclesThreshold = new BN(1)
        p.cycleStartedAt = win.subn(3600).sub(p.cycleDurationSeconds)
      }
      p.closureTally.start = win.subn(86400)
      p.closureTally.deadline = win
      p.ballot.winningDeadline = win
      p.ballot.noticeSeconds = p.closureTiming.notice = new BN(notice)
    }],
    [f.ballot, 'closureBallot', b => {
      b.deadline = win
      b.openedAt = win.subn(86400)
      b.noticeSeconds = new BN(notice)
    }],
  ]
  if (active) edits.push(
    [f.control, 'control', c => { c.cutoff = c.cutoff.add(shift); c.boundary = c.boundary.add(shift) }],
    [f.progress, 'rolloverProgress', p => { p.cutoff = p.cutoff.add(shift) }],
  )
  return edits
}

const orders = [
  { publish: false, paymentFirst: false },
  { publish: false, paymentFirst: true },
  { publish: true, paymentFirst: false },
  { publish: true, paymentFirst: true },
  { publish: false, paymentFirst: false, notice: 86400 },
]
async function seedActive(f, interrupt = false) {
  const { pool, member } = f
  const proposals = []
  for (const i of [0, 1]) {
    const request = pda('request', pool, i)
    await program.methods.requestWithdrawal({
      recipient: ata(recipient), amount: units(10 * (i + 1)), justificationHash: zeros, requiresProposal: true,
    }).accounts({ request, pool, member: member(creator), memberWallet: creator.publicKey }).signers([creator]).rpc()
    proposals.push(await f.propose({ approveWithdrawal: { request } }, request))
  }
  proposals.push(await f.propose({ configurationModification: {
    ...settings, rebateRate: new BN(500_000), rebateCap: new BN(750_000),
  } }))
  for (let cycle = 0; cycle < 3; cycle++) {
    if (cycle === 1) for (const proposal of proposals) await f.vote(proposal)
    await f.deposit()
    if (cycle === 2 && interrupt) {
      const opening = await f.state()
      for (let attempt = 0; attempt < 30; attempt++) {
        await runRollover(program, pool, opening, admin, { maxBatches: 1 })
        const c = await f.guard()
        if (c.phase.budget && c.workCursor.eqn(1)) {
          assert(c.liabilityTail.isZero() && c.outstanding.isZero())
          await f.elect()
          return
        }
      }
      assert.fail('Did not interrupt budget staging')
    }
    await f.roll()
  }
  await f.deposit()
  await prepareRollover(program, pool, await f.state(), admin)
  await f.step(await f.checkpoint(), [member(creator)])
  assert((await f.guard()).phase.completion && (await f.read()).reservedRebate.eqn(750000))
  await f.elect()
}

async function verifyActive(f, { publish, paymentFirst, notice = 0 }) {
  const { pool, control, progress, vault } = f
  const budget = pda('budget', pool, 3)
  const rebate = pda('rebate', pool, 4)
  const destination = ata(recipient)
  const pay = (i, to = destination, signer = admin) => program.methods.settleWithdrawal().accounts({
    pool, control, progress, budget, mint, vault, liability: pda('liability', pool, i),
    request: pda('request', pool, i), destination: to, cranker: signer.publicKey,
  }).signers(signer === admin ? [] : [signer]).rpc()
  const reserves = async (unpaid, earned = 0) => {
    const [record, c, p] = await Promise.all([program.account.budget.fetch(budget), f.guard(), f.state()])
    assert(record.requested.eq(units(30)) && record.paid.add(record.reserved).eq(record.requested))
    assert(record.reserved.eq(units(unpaid)) && c.outstanding.eq(record.reserved))
    assert(c.rebateReserve.eqn(earned) && p.withdrawalReserve.eq(c.outstanding.add(c.rebateReserve)))
    assert.equal(await balance(destination), BigInt(30 - unpaid) * 1_000_000n)
  }
  const before = await balance(ata(creator))
  const old = await f.checkpoint()
  assert(old.phase.completion && old.cycle.eqn(3))
  assert.equal(await balance(vault), 50_000_000n)
  await reserves(30)
  await assert.rejects(f.claim(), /CycleRollRequired/)
  await assert.rejects(f.tally(creator), /CycleRollRequired/)
  if (publish) await assert.rejects(f.recover(old), /ClosureRecoveryNotDue/)
  else await assert.rejects(f.step(old, [rebate]), /RolloverRecoveryDue/)
  if (paymentFirst) {
    await pay(0)
    await reserves(20)
    await assert.rejects(f.recover(old), /InvalidRolloverProgress/)
    await assert.rejects(f.step(old, [rebate]), /InvalidRolloverProgress/)
  }
  let unpaid = paymentFirst ? 20 : 30
  const earned = publish ? 750_000 : 0
  const expected = 20_000_000n - BigInt(earned)
  if (!notice) await freezeAccount(rpc, admin, destination, mint, admin)
  const frozen = async () => {
    await assert.rejects(pay(1), /0x11|Account is frozen|AccountFrozen/)
    assert.equal((await program.account.liability.fetch(pda('liability', pool, 1))).paid, false)
    assert.deepEqual((await program.account.withdrawalRequest.fetch(pda('request', pool, 1))).status, { outstanding: {} })
  }
  if (!notice) await frozen()
  await reserves(unpaid)
  const checkpoint = await f.checkpoint()
  if (publish) await f.step(checkpoint, [rebate])
  else await f.recover(checkpoint)
  const closed = await f.state()
  const done = await f.read()
  assert(closed.isClosing && (await f.guard()).owner.closure)
  assert(closed.currentCycle.eqn(publish ? 4 : 3))
  assert(!done.active && !done.stagedPool.length && done.reservedRebate.isZero())
  assert(done.lastCompletedOperations.eqn(publish ? 2 : 5))
  assert.equal(closed.closingConferredPoolCapital.add(closed.closingNonConferredBasis).toString(), String(expected))
  await assert.rejects(f.recover(checkpoint, true), /InvalidRolloverProgress/)
  await assert.rejects(f.step(checkpoint, [rebate], peer), publish ? /ConstraintSeeds/ : /InvalidRolloverProgress/)
  await assert.rejects(f.tally(creator), /ClosureJournalIncomplete/)
  const records = id => [pda('budget', pool, id), pda('rebate', pool, id)]
  const pair = i => [pda('liability', pool, i), pda('request', pool, i)]
  for (const id of [1, 2]) await f.batch((await f.guard()).batch, records(id))
  const begin = (await f.guard()).batch
  await assert.rejects(f.batch(begin, records(3)), /InvalidWithdrawalAccount/)
  await assert.rejects(f.batch(begin, [...records(3), ...pair(1)]), /InvalidWithdrawalAccount/)
  await f.batch(begin, [...records(3), ...pair(0)])
  await assert.rejects(f.batch(begin, [...records(3), ...pair(0)], true), /InvalidRolloverProgress/)
  const interrupted = await f.guard()
  assert(interrupted.liabilityCursor.eqn(1) && !interrupted.journalVerified)
  if (notice) {
    // A payment between two batches changes both the checkpoint and the
    // audited prefix. The stale transaction cannot count the payment twice.
    await pay(0)
    unpaid -= 10
    assert((await f.guard()).rangePaid.eq(units(10)))
    await assert.rejects(f.batch(interrupted.batch, [...records(3), ...pair(1)]), /InvalidRolloverProgress/)
    await freezeAccount(rpc, admin, destination, mint, admin)
  }
  await f.reconcile()
  const verified = await f.guard()
  assert(verified.journalVerified && verified.liabilityCursor.eq(verified.liabilityTail))
  assert(verified.auditedOutstanding.eq(units(unpaid)) && verified.auditedRebates.eqn(earned))
  await f.tally(creator)
  await frozen()
  await assert.rejects(pay(1, ata(peer)), /RecipientMismatch/)
  await reserves(unpaid, earned)
  if (notice) await assert.rejects(f.claim(), /ClosureNoticePending/)
  else if (!paymentFirst) {
    await f.claim()
    assert.equal(await balance(ata(creator)) - before, expected)
    assert.equal(await balance(vault), BigInt(unpaid) * 1_000_000n + BigInt(earned))
  }
  await thawAccount(rpc, admin, destination, mint, admin)
  await pay(1, destination, peer)
  await reserves(unpaid - 20, earned)
  if (unpaid === 30) await pay(0)
  await reserves(0, earned)
  await assert.rejects(pay(1), /InvalidWithdrawalAccount/)
  if (publish) {
    const beforeRebate = await balance(treasuryUsdc)
    await rolloverOperator(program, pool, admin).collect(new BN(4), treasuryUsdc)
    assert.equal(await balance(treasuryUsdc) - beforeRebate, BigInt(earned))
    await reserves(0)
  } else assert.equal(await rpc.getAccountInfo(rebate), null)
  if (paymentFirst) {
    assert.equal(await balance(vault), expected)
    await f.claim()
    assert.equal(await balance(ata(creator)) - before, expected)
  }
  const final = await f.state()
  assert.equal(final.closingVaultBasis.toString(), String(expected))
  assert(final.cumulativeBenefitPerMember.eq(closed.cumulativeBenefitPerMember))
  assert((await f.read()).lastCompletedOperations.eq(done.lastCompletedOperations))
  assert.equal(await balance(vault), notice ? expected : 0n)
  await assert.rejects(f.claim(), notice ? /ClosureNoticePending/ : /ClosureRefundAlreadyClaimed/)
  console.log(publish ? 'Published' : 'Recovered', paymentFirst ? 'after first payment' : 'before payments',
    { notice, expected, earned, operations: done.lastCompletedOperations.toNumber() })
}


async function publishedMember(f, w) {
  const raw = await rpc.getAccountInfo(f.member(w))
  const cycle = BigInt((await f.state()).currentCycle.toString())
  return program.coder.accounts.decode('member', Buffer.from(selectMemberImage(raw.data, cycle)))
}

async function seedPartial(f) {
  assert((await publishedMember(f, creator)).surplusAmount.eq(units(4)))
  assert((await f.state()).totalNonConferredCapital.eq(units(4)))
  await f.deposit(creator, units(6))
  await assert.rejects(f.deposit(creator, new BN(1)), /OverfundingCapExceeded/)
  assert.equal(await balance(f.vault), 10_000_000n)
  await f.roll()
  const funded = await publishedMember(f, creator)
  assert(funded.isFunded && funded.surplusAmount.isZero())
  const s = await f.state()
  assert(s.totalNonConferredCapital.isZero() && s.totalConferredCapital.eq(units(10)))
  await f.deposit()
  await f.roll()
  const target = f.member(creator)
  const proposal = await f.propose({ setSpenderLimit: { member: target, cap: units(5) } }, target)
  await f.deposit()
  await f.roll()
  await f.vote(proposal)
  await f.deposit()
  await f.roll()
  const finalize = () => program.methods.finalizeProposal().accounts({ pool: f.pool, proposal })
  await assert.rejects(finalize().rpc(), /ProposalNotOpen/)
  await assert.rejects(finalize().remainingAccounts([meta(pda('cycle-electorate', f.pool, 3), false)]).rpc(), /ProposalNotOpen/)
  assert.deepEqual((await program.account.proposal.fetch(proposal)).state, { executable: {} })
  await f.elect()
}

async function admitRoster(f) {
  const { member } = f
  const admits = []
  for (const w of [peer, small]) admits.push(await f.propose({
    admitMember: { candidateWallet: w.publicKey, vouchedBy: creator.publicKey },
  }, member(w)))
  for (let i = 0; i < 3; i++) {
    if (i === 1) for (const proposal of admits) await f.vote(proposal)
    await f.deposit()
    await f.roll()
  }
  assert.equal((await f.state()).memberCount, 3)
  for (const w of [peer, small]) assert((await publishedMember(f, w)).vouchedBy.equals(creator.publicKey))
}

async function seedRoster(f, eviction) {
  const { pool, vault, member } = f
  await admitRoster(f)
  await assert.rejects(rolloverOperator(program, pool, small).ballotAction('open'), /NoUnrealizedBenefit/)
  await f.deposit()
  await f.deposit(peer)
  await f.roll()
  // Split the 45 USDC expense between both funded members of the ending
  // cycle. The exiting member retains their net weight after unlinking.
  const request = pda('request', pool, 0)
  await program.methods.requestWithdrawal({
    recipient: ata(recipient), amount: units(45), justificationHash: zeros, requiresProposal: true,
  }).accounts({ request, pool, member: member(creator), memberWallet: creator.publicKey }).signers([creator]).rpc()
  const spend = await f.propose({ approveWithdrawal: { request } }, request)
  const evict = eviction ? await f.propose({ evictMember: { member: member(small) } }, member(small)) : null
  for (let i = 3; i < 6; i++) {
    if (i === 4) for (const w of [creator, peer]) {
      await f.vote(spend, w)
      if (evict) await f.vote(evict, w)
    }
    if (i === 5) {
      await f.deposit(small, units(2))
      if (!evict) await program.methods.leavePool().accounts({
        global, pool, vault, member: member(peer), user: peer.publicKey, userUsdc: ata(peer), prevMember: null,
      }).signers([peer]).rpc()
    }
    await f.deposit()
    if (i !== 5 || evict) await f.deposit(peer)
    await f.roll(eviction ? 1 : 20)
  }
  const s = await f.state()
  assert(s.withdrawalReserve.eq(units(45)))
  assert.equal(s.memberCount, 2)
  assert(s.totalNonConferredCapital.eq(units(2)))
  if (evict) {
    assert.deepEqual((await program.account.proposal.fetch(evict)).state, { executed: {} })
    const target = await publishedMember(f, small)
    assert(target.status.evicted && target.claimableSurplusEscrow.eq(units(2)))
    assert(s.totalEscrowedSurplus.eq(units(2)))
  } else assert((await publishedMember(f, peer)).status.exited)
  const nominate = (signer, owner) => program.methods.openClosureBallot(new BN(1)).accounts({
    pool, control: f.control, ballot: f.ballot, previous: null, signer: signer.publicKey, voter: member(owner),
  }).signers([signer]).rpc()
  await assert.rejects(nominate(peer, creator), /ConstraintSeeds|Unauthorized/)
  const inactive = eviction ? small : peer
  await f.elect(inactive)
  // Serialize a competing transaction built for the same sequence, then a fresh open.
  await assert.rejects(nominate(creator, creator), /already in use/)
  assert((await program.account.closureBallot.fetch(f.ballot)).nominator.equals(inactive.publicKey))
  await assert.rejects(rolloverOperator(program, pool, inactive).ballotAction('reject'), /Unauthorized/)
  await assert.rejects(rolloverOperator(program, pool, creator).ballotAction('open'), /ClosureBallotLive/)
  assert((await f.state()).ballot.sequence.eqn(1))
}

async function seedCases() {
  const pools = { active: await create(), staging: await create(), partial: await create(4), none: await create(), owed: await create(),
    expired: await create(), escrow: await create(), exited: await create() }
  await Promise.all([
    seedActive(pools.active), seedActive(pools.staging, true), seedPartial(pools.partial), pools.none.elect(), pools.owed.elect(), pools.expired.elect(),
    seedRoster(pools.escrow, true), seedRoster(pools.exited, false),
  ])
  const edits = []
  const keys = [...external]
  const names = {}
  for (const [name, f] of Object.entries(pools)) {
    names[name] = f.pool
    keys.push(f.vault)
    if (name === 'staging') edits.push(...await retime(f, { active: true, expired: true }))
    else if (name !== 'active' && name !== 'escrow') edits.push(...await retime(f, { owed: name === 'owed' || name === 'expired', expired: name === 'expired' }))
  }
  await writeFile(join(dir, 'pools.json'), JSON.stringify(names))
  // Wait for every pool to settle before copying any program accounts.
  for (const [i, { publish, notice }] of orders.entries()) {
    const active = await retime(pools.active, { active: true, expired: !publish, notice })
    // Reuse the same funded roster with a 2 USDC eviction escrow. Trigger
    // automatic closure before W, during notice and after notice respectively.
    const escrow = await retime(pools.escrow, i < 2 ? {} : {
      auto: true, notice: 3600, age: [-1800, 300, 7200][i - 2],
    })
    const mismatch = i === 1 ? [
      [pools.staging.control, 'control', c => { c.outstanding = new BN(1) }],
      [pools.staging.pool, 'pool', p => { p.withdrawalReserve = new BN(1) }],
    ] : []
    await saveGenesis(program, keys, [...edits, ...active, ...escrow, ...mismatch], i + 1)
    // Omit the actual inventory page, leaving the canonical request and
    // staging evidence intact for permissionless recovery.
    const page = pda('rollover-inventory', pools.staging.pool, 0) + '.json'
    await rename(join(dir, 'seed-' + (i + 1), page), join(dir, 'omitted-' + i + '.json'))
  }
  console.log('Saved unstarted boundaries, partial deposit, eviction escrow and exit')
}

async function verifyStaging(f) {
  const { pool } = f
  assert.equal(await rpc.getAccountInfo(pda('rollover-inventory', pool, 0)), null)
  await f.recover(await f.checkpoint())
  assert((await f.guard()).owner.closure)
  if (stage === 2) {
    await assert.rejects(f.reconcile(), /WithdrawalReserveProtected/)
    await assert.rejects(f.tally(creator), /ClosureJournalIncomplete/)
    assert(!(await f.guard()).journalVerified)
    return
  }
  await f.reconcile()
  const c = await f.guard()
  assert(c.journalVerified && c.liabilityTail.eqn(1) && c.liabilityCursor.eqn(1))
  assert(c.outstanding.isZero() && (await f.state()).pendingApprovals.isZero())
  for (const i of [0, 1]) {
    const r = await program.account.withdrawalRequest.fetch(pda('request', pool, i))
    assert(r.status.paymentFailed && r.failure.poolClosed && r.liabilityIndex === null && r.retryProposal === null)
  }
  await assert.rejects(f.batch(c.batch, []), /InvalidRolloverProgress/)
  await f.tally(creator)
  await f.claim()
  assert.equal(await balance(f.vault), 0n)
  console.log('Verified interrupted staging, missing inventory, no provisional holds or successors')
}

async function verifyUnstarted({ none, owed, expired, partial }) {
  await assert.rejects(none.step(await none.checkpoint(), [none.member(creator)]), /ClosurePending/)
  await none.finalize()
  assert((await none.state()).currentCycle.isZero() && (await none.guard()).owner.closure)
  const due = f => f.state().then(p => p.ballot.winningDeadline.addn(14400))
  await owed.step(await owed.checkpoint(), [owed.member(creator)])
  const acquired = await owed.guard()
  assert(acquired.owner.rollover && acquired.queuedBoundary.eqn(1) && acquired.recoveryAt.eq(await due(owed)))
  const retry = await owed.checkpoint()
  await assert.rejects(owed.step(retry, []), /IncompleteMemberList/)
  assert((await owed.guard()).batch.eq(retry.batch))
  await owed.step(retry, [owed.member(creator)], peer)
  await owed.roll()
  assert((await owed.state()).currentCycle.eqn(1) && (await owed.guard()).owner.closure)
  await assert.rejects(owed.step(await owed.checkpoint(), [owed.member(creator)]), /PoolIsClosing/)
  await assert.rejects(expired.step(await expired.checkpoint(), [expired.member(creator)]), /RolloverRecoveryDue/)
  await expired.finalize()
  assert((await expired.guard()).recoveryAt.eq(await due(expired)))
  await assert.rejects(expired.step(await expired.checkpoint(), [expired.member(creator)], peer), /RolloverRecoveryDue/)
  await expired.recover(await expired.checkpoint())
  assert((await expired.guard()).owner.closure && (await expired.state()).currentCycle.isZero())

  await partial.finalize()
  await assert.rejects(partial.deposit(), /PoolIsClosing/)
  const closed = await partial.state()
  assert(closed.closingNonConferredBasis.isZero() && closed.closingConferredPoolCapital.eq(units(40)))
  const start = await balance(ata(creator))
  await partial.reconcile()
  await partial.tally(creator)
  await partial.claim()
  assert.equal(await balance(ata(creator)) - start, 40_000_000n)
  assert.equal(await balance(partial.vault), 0n)
  console.log('Verified unstarted, owed, expired and exact 40 USDC partial creator refund')
}

async function verifyAutomaticNotice(f) {
  const { pool, vault, member, ballot } = f
  const release = () => program.methods.claimEvictionRefund().accounts({
    global, pool, vault, member: member(small), memberWallet: small.publicKey, userUsdc: ata(small),
  }).signers([small]).rpc()
  if (stage !== 6) await f.roll()
  const state = await f.state()
  const control = await f.guard()
  assert(state.isClosing && control.owner.closure && state.lockedConsecutiveCycles.eqn(1))
  const vote = await program.account.closureBallot.fetch(ballot)
  assert(vote.result.voting && vote.noticeSeconds.eqn(3600))
  if (stage === 3 || stage === 6) {
    assert(control.noticeEnd.isZero() && state.ballot.winningDeadline.isZero())
  } else {
    assert(control.noticeEnd.eq(vote.deadline.add(vote.noticeSeconds)))
    assert(state.ballot.winningDeadline.eq(vote.deadline))
  }
  if (stage === 3) {
    await assert.rejects(rolloverOperator(program, pool, creator).ballotAction('reject'), /PoolIsClosing/)
    await assert.rejects(f.finalize(), /ClosureBallotLive/)
    // Advance the unfinalized ballot clock on a copy of this exact seal.
    const now = await rpc.getBlockTime(await rpc.getSlot())
    assert(Number.isSafeInteger(now))
    await saveGenesis(program, [...external, vault], [[ballot, 'closureBallot', b => {
      b.deadline = new BN(now - 300)
      b.openedAt = b.deadline.subn(86400)
    }], [pool, 'pool', p => {
      p.closureTally.deadline = new BN(now - 300)
      p.closureTally.start = p.closureTally.deadline.subn(86400)
    }]], 6)
  } else {
    await f.finalize()
    assert((await program.account.closureBallot.fetch(ballot)).result.won)
    assert.deepEqual((await f.state()).ballot, state.ballot)
    assert((await f.guard()).noticeEnd.eq(control.noticeEnd))
  }
  const before = await balance(vault)
  if (stage === 3) {
    await assert.rejects(f.claim(), /ClosureJournalIncomplete/)
    await assert.rejects(release(), /ClosureJournalIncomplete/)
  }
  await f.reconcile()
  if (stage === 4) {
    await assert.rejects(f.claim(), /ClosureNoticePending/)
    await assert.rejects(release(), /ClosureNoticePending/)
    assert.equal(await balance(vault), before)
  } else {
    const creatorStart = await balance(ata(creator))
    const smallStart = await balance(ata(small))
    await f.claim()
    await release()
    assert.equal(await balance(ata(creator)) - creatorStart, 57_500_000n)
    assert.equal(await balance(ata(small)) - smallStart, 2_000_000n)
    assert.equal(before - await balance(vault), 59_500_000n)
  }
  console.log('Automatic closure, member and eviction refunds', { stage, noticeEnd: control.noticeEnd.toString() })
}

async function verifyRoster(f, eviction, reverse) {
  const { pool, member, vault } = f
  await f.finalize()
  const decided = await program.account.closureBallot.fetch(f.ballot)
  assert(decided.result.won && decided.yes.isZero() && decided.no.isZero())
  const head = eviction ? peer : small
  if (!reverse) {
    await f.reconcile()
    await assert.rejects(f.tally(creator), /IncompleteMemberList/)
    await f.tally(head)
    await assert.rejects(f.claim(), /ClosureClaimsNotTallied/)
    await assert.rejects(f.tally(head, creator), /IncompleteMemberList/)
  }
  const key = w => member(w).toBase58()
  await prepareClosureClaims(rpc, program.programId, pool, vault, key(head),
    new Map([[key(head), key(creator)], [key(creator), null]]), tx => provider.sendAndConfirm(tx))
  const release = (replay = false) => program.methods.claimEvictionRefund().accounts({
    global, pool, vault, member: member(small), memberWallet: small.publicKey, userUsdc: ata(small),
  }).preInstructions(replayInstructions(replay)).signers([small]).rpc()
  if (eviction) await assert.rejects(f.claim(small), /MemberNotActive/)
  const pay = async () => {
    const start = await balance(ata(recipient))
    await rolloverOperator(program, pool, admin).settle(new BN(0))
    assert.equal(await balance(ata(recipient)) - start, 45_000_000n)
  }
  if (reverse) await pay()
  const claims = [[creator, 57_500_000n], [peer, eviction ? 17_500_000n : 7_500_000n], [small, 2_000_000n]]
  for (const [w, expected] of reverse ? claims.reverse() : claims) {
    const start = await balance(ata(w))
    if (eviction && w === small) await release()
    else await f.claim(w)
    assert.equal(await balance(ata(w)) - start, expected)
  }
  if (!reverse) {
    assert.equal(await balance(vault), 45_000_000n)
    await pay()
  }
  const final = await f.state()
  assert(final.withdrawalReserve.isZero())
  assert(final.closingNonConferredBasis.eq(units(2)))
  assert(final.totalEscrowedSurplus.isZero() && final.totalNonConferredCapital.isZero())
  assert.equal(await balance(vault), 0n)
  if (eviction) await assert.rejects(release(true), /NoRefundOwed/)
  await assert.rejects(f.claim(peer, true), /ClosureRefundAlreadyClaimed/)
  console.log(eviction ? 'Eviction escrow' : 'Exited member and senior surplus', reverse ? 'senior first' : 'junior first')
}

// Replay the pre-retirement wire format. Require dispatch failure even when
// the legacy accounts exist and the candidate could otherwise join.
async function rejectReward(f, { budget, budgetVault }, funding) {
  const receipt = pda('sponsored_enrollment', peer.publicKey)
  const signer = funding ? creator : peer
  const accounts = funding
    ? [meta(f.pool, false), meta(ata(creator))]
    : [meta(f.pool), meta(ata(peer)), meta(f.vault), meta(f.member(peer)), meta(receipt)]
  const keys = [
    { ...meta(signer.publicKey), isSigner: true }, meta(global, false), ...accounts,
    meta(budget), meta(budgetVault), meta(mint, false), meta(TOKEN_PROGRAM_ID, false),
    meta(ASSOCIATED_TOKEN_PROGRAM_ID, false), meta(SystemProgram.programId, false),
  ]
  // Anchor represents absent optional proposal and inviter by the program ID.
  if (!funding) keys.push(meta(program.programId, false), meta(program.programId, false))
  const amount = units(1).toArrayLike(Buffer, 'le', 8)
  const data = funding
    ? Buffer.from([201, 174, 26, 31, 216, 128, 90, 207, 1, 0, 0, 0, ...amount])
    : Buffer.from([175, 77, 215, 6, 158, 231, 122, 100, ...amount, ...zeros, ...zeros])
  const snapshot = () => rpc.getMultipleAccountsInfo(keys.filter(k => k.isWritable).map(k => k.pubkey))
  const before = await snapshot()
  const tx = new Transaction().add({ programId: program.programId, keys, data })
  await assert.rejects(provider.sendAndConfirm(tx, [signer]), /InstructionFallbackNotFound|custom program error: 0x65\b/)
  assert.deepEqual(await snapshot(), before)
}

const joinPool = (f, initialDeposit) => program.methods.joinPool({
  initialDeposit, aliasHash: zeros, encryptionPublicKey: zeros,
}).accounts({
  user: peer.publicKey, global, pool: f.pool, userUsdc: ata(peer), vault: f.vault, member: f.member(peer),
}).signers([peer]).rpc()

async function verifyOpenAdmission(f, addresses) {
  await rejectReward(f, addresses, false)
  await assert.rejects(joinPool(f, new BN(1)), /DepositBelowMinimum/)
  const before = await balance(ata(peer))
  const capital = await balance(f.vault)
  const reward = await balance(addresses.budgetVault)
  await joinPool(f, units(1))
  assert.equal(await balance(ata(peer)), before - 1_000_000n)
  assert.equal(await balance(f.vault), capital + 1_000_000n)
  assert.equal(await balance(addresses.budgetVault), reward)
  assert.equal(await rpc.getAccountInfo(pda('sponsored_enrollment', peer.publicKey)), null)
  assert.equal((await f.state()).memberCount, 2)
  assert.equal((await publishedMember(f, peer)).vouchedBy, null)
  console.log('Verified retired instructions and member-funded open admission')
}

// Seed historical accounts directly in the next isolated genesis so recovery
// remains testable when fresh deployments can no longer fund a budget.
async function enrollmentRecovery() {
  const scenarios = ['ordinary', 'empty', 'immediate', 'handoff', 'expired']
  const addresses = pool => {
    const [budget, bump] = PublicKey.findProgramAddressSync([Buffer.from('enrollment'), pool.toBuffer()], program.programId)
    return { budget, bump, budgetVault: getAssociatedTokenAddressSync(mint, budget, true) }
  }
  if (!stage) {
    const keys = [...external]
    const edits = []
    const budgets = []
    for (const name of scenarios) {
      const f = await create()
      const { budget, bump, budgetVault } = addresses(f.pool)
      if (name === 'ordinary') {
        await rejectReward(f, { budget, budgetVault }, true)
        edits.push([f.pool, 'pool', p => { p.admissionMode = { open: {} } }])
      }
      const slots = name === 'empty' ? 0 : 1
      const tx = new Transaction().add(createAssociatedTokenAccountInstruction(admin.publicKey, budgetVault, budget, mint))
      // Include an extra credit above the face value of the remaining slot.
      if (slots) tx.add(createMintToInstruction(mint, budgetVault, admin.publicKey, 1_000_007n))
      await provider.sendAndConfirm(tx)
      const data = await program.coder.accounts.encode('enrollmentBudget', {
        pool: f.pool, vault: budgetVault, slots, rewardUsdc: units(1), bump,
      })
      budgets.push({ pubkey: budget.toBase58(), account: {
        owner: program.programId.toBase58(), lamports: await rpc.getMinimumBalanceForRentExemption(data.length),
        data: [data.toString('base64'), 'base64'], executable: false, rentEpoch: 0,
      } })
      keys.push(f.vault, budgetVault)
      if (name === 'ordinary' || name === 'empty') continue
      await f.elect()
      edits.push(...await retime(f, { owed: name !== 'immediate', expired: name === 'expired', notice: 86400 }))
    }
    await saveGenesis(program, keys, edits)
    for (const row of budgets) await writeFile(join(dir, 'seed-1', row.pubkey + '.json'), JSON.stringify(row), { flag: 'wx' })
    return
  }

  for (const [id, name] of scenarios.entries()) {
    const f = fixture(pda('pool', id))
    const { budget, budgetVault } = addresses(f.pool)
    const cancel = (signer = creator, overrides = {}, retry = false) => program.methods.cancelEnrollment().accounts({
      global, pool: f.pool, creator: signer.publicKey, creatorUsdc: ata(signer), budget, budgetVault, ...overrides,
    }).preInstructions(replayInstructions(retry)).signers([signer]).rpc()
    const protectedState = () => rpc.getMultipleAccountsInfo([f.pool, f.control, f.vault, f.member(creator)])
    const amount = name === 'empty' ? 0n : 1_000_007n
    const before = await balance(ata(creator))
    if (name === 'ordinary') {
      await verifyOpenAdmission(f, { budget, budgetVault })
      const otherMint = await createMint(rpc, admin, admin.publicKey, null, 6)
      const wrongMint = await createAssociatedTokenAccount(rpc, admin, otherMint, creator.publicKey)
      await assert.rejects(cancel(peer), /ConstraintHasOne/)
      await assert.rejects(cancel(creator, { creatorUsdc: ata(peer) }), /Unauthorized/)
      await assert.rejects(cancel(creator, { creatorUsdc: wrongMint }), /WrongMint/)
      await assert.rejects(cancel(creator, { budgetVault: f.vault }), /InvalidVault/)
    } else if (name !== 'empty') {
      await assert.rejects(cancel(), /ClosurePending/)
      await f.finalize()
      if (name !== 'immediate') {
        assert((await f.guard()).queuedBoundary.eqn(1))
        await assert.rejects(cancel(), /ClosurePending/)
        if (name === 'expired') await f.recover(await f.checkpoint())
        else {
          await f.step(await f.checkpoint(), [f.member(creator)])
          await assert.rejects(cancel(), /CycleRollRequired/)
          await f.step(await f.checkpoint(), [f.member(creator)], peer)
          await f.roll()
        }
      }
      assert((await f.guard()).owner.closure && (await f.state()).isClosing)
    }
    const guard = await protectedState()
    const accounts = [budget, budgetVault]
    const funded = await rpc.getMultipleAccountsInfo(accounts)
    assert.equal(await balance(budgetVault), amount)
    if (name === 'immediate') {
      await freezeAccount(rpc, admin, ata(creator), mint, admin)
      await assert.rejects(cancel(), /0x11|AccountFrozen/)
      assert.deepEqual(await rpc.getMultipleAccountsInfo(accounts), funded)
      await thawAccount(rpc, admin, ata(creator), mint, admin)
    }
    const sol = await rpc.getBalance(creator.publicKey)
    await cancel()
    assert.equal(await rpc.getBalance(creator.publicKey) - sol, funded[0].lamports + funded[1].lamports)
    assert.deepEqual(await rpc.getMultipleAccountsInfo(accounts), [null, null])
    await assert.rejects(cancel(creator, {}, true), /AccountNotInitialized/)
    assert.equal(await balance(ata(creator)) - before, amount)
    assert.deepEqual(await protectedState(), guard)
    console.log('Verified creator recovery', name, amount)
  }
  const vouched = await create()
  await assert.rejects(joinPool(vouched, units(1)), /AdmissionGated/)
  await admitRoster(vouched)
  console.log('Verified governance-approved vouched admission')
}

// Shift the clock only. Preserve the program's winning guard, including
// its zero value after a blocking objection.
async function verifyBallots() {
  if (!stage) {
    const edits = [], keys = [...external]
    for (const blocked of [true, false]) {
      const f = await create()
      const op = rolloverOperator(program, f.pool, creator)
      const before = await op.status()
      assert.equal(before.wallet.unrealized, '10000000')
      assert(before.wallet.canNominate && !before.wallet.canObject)
      await f.elect()
      const live = await op.status()
      assert(!live.wallet.canNominate && live.wallet.canObject && live.ballot.nominator === creator.publicKey.toBase58())
      await assert.rejects(f.finalize(), /ClosureBallotLive/)
      if (blocked) {
        await op.ballotAction('reject')
        await assert.rejects(op.ballotAction('reject'), /Closure choice already recorded/)
      }
      assert.equal((await f.state()).ballot.winningDeadline.isZero(), blocked)
      const now = await rpc.getBlockTime(await rpc.getSlot())
      assert(Number.isSafeInteger(now))
      const deadline = new BN(now - 300)
      keys.push(f.vault)
      edits.push([f.pool, 'pool', p => {
        p.cycleStartedAt = deadline.subn(3600)
        p.closureTally.start = deadline.subn(86400)
        p.closureTally.deadline = deadline
        if (!blocked) p.ballot.winningDeadline = deadline
      }], [f.ballot, 'closureBallot', b => {
        b.openedAt = deadline.subn(86400)
        b.deadline = deadline
      }])
    }
    await saveGenesis(program, keys, edits)
    return
  }
  for (const [id, blocked] of [true, false].entries()) {
    const f = fixture(pda('pool', id))
    assert.equal(await rpc.getAccountInfo(f.member(recipient)), null)
    const outsider = rolloverOperator(program, f.pool, recipient)
    const expired = await outsider.status()
    assert.equal(expired.ballot.objectionsRequired, '1')
    assert.equal(expired.ballot.no, blocked ? '1' : '0')
    assert(!expired.wallet.canObject && !expired.wallet.canNominate)
    assert((await outsider.ballotAction('finalize')).tx)
    const op = rolloverOperator(program, f.pool, creator)
    const result = await op.status()
    assert.equal(result.ballot.result, blocked ? 'Lost' : 'Won')
    assert.equal(result.sealed, !blocked)
    assert(!result.wallet.canNominateNext)
    if (blocked) {
      await assert.rejects(op.ballotAction('open'), /RepeatClosureNominator/)
    } else {
      await f.reconcile()
      await f.tally(creator)
      await f.claim()
      assert.equal(await balance(f.vault), 0n)
      const paid = await op.status()
      assert.equal(paid.refundPhase, 'Ready')
      assert(paid.control.journalVerified && paid.wallet.refundClaimed && paid.wallet.unrealized === '0')
    }
    console.log('Nonmember finalized', result.ballot.result, 'objections', result.ballot.no)
  }
}

if (process.env.COMFI_TEST_BALLOT === '1') {
  await verifyBallots()
} else if (process.env.COMFI_TEST_RECOVERY === '1') {
  await enrollmentRecovery()
} else if (stage === 0) {
  await seedCases()
} else {
  const pools = await load(join(dir, 'pools.json'))
  for (const name in pools) pools[name] = fixture(new PublicKey(pools[name]))
  if (stage <= orders.length) await verifyActive(pools.active, orders[stage - 1])
  if (stage >= 3) await verifyAutomaticNotice(pools.escrow)
  if (stage <= 2) await verifyStaging(pools.staging)
  if (stage === 1) await verifyUnstarted(pools)
  if (stage <= 2) {
    await verifyRoster(pools.escrow, true, stage === 2)
    await verifyRoster(pools.exited, false, stage === 2)
  }
}
