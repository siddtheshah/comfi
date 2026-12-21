import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js'
import {
  BOOKING_COMMITMENT_DOMAIN,
  RECEIPT_COMMITMENT_DOMAIN,
  buildBookingCommitmentMessage,
  buildReceiptCommitmentMessage,
  createSignedEd25519Instruction,
  deriveReceiptClaimPda,
  deriveSlotBookingPda,
  evaluateWorkItem,
  reconcileAndExecuteWorkItem,
  runProviderKeeperPass,
} from '../../../scripts/automation-keeper.mjs'

const programId = new PublicKey('H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK')

test('commitment builders and PDA derivations enforce strict input validation', () => {
  const deployer = Keypair.generate().publicKey
  const automation = Keypair.generate().publicKey
  const venueUsdc = Keypair.generate().publicKey
  const claimant = Keypair.generate().publicKey
  const claimantUsdc = Keypair.generate().publicKey
  const receiptHash = createHash('sha256').update('receipt-001').digest()

  const bookingMsg = buildBookingCommitmentMessage({
    programId,
    parentDeployer: deployer,
    automation,
    slotKey: 202650n,
    dueAt: 1_790_000_000n,
    cutoffAt: 1_790_003_600n,
    venueUsdc,
    priceUsdc: 2_000_000n,
    callerRewardUsdc: 100_000n,
  })
  assert.ok(bookingMsg.subarray(0, BOOKING_COMMITMENT_DOMAIN.length).equals(BOOKING_COMMITMENT_DOMAIN))
  assert.equal(bookingMsg.length, BOOKING_COMMITMENT_DOMAIN.length + 32 * 4 + 8 * 5)

  const receiptMsg = buildReceiptCommitmentMessage({
    programId,
    parentDeployer: deployer,
    automation,
    receiptHash,
    category: 'Food pantry supplies',
    receiptAmountUsdc: 3_000_000n,
    expiresAt: 1_790_010_000n,
    claimantOwner: claimant,
    claimantUsdc,
    rewardUsdc: 1_000_000n,
    callerRewardUsdc: 100_000n,
  })
  assert.ok(receiptMsg.subarray(0, RECEIPT_COMMITMENT_DOMAIN.length).equals(RECEIPT_COMMITMENT_DOMAIN))
  assert.equal(receiptMsg.length, RECEIPT_COMMITMENT_DOMAIN.length + 32 * 7 + 8 * 4)

  assert.throws(() => deriveSlotBookingPda(programId, deployer, 0n), /slotKey must be positive/)
  assert.throws(() => deriveReceiptClaimPda(programId, automation, Buffer.alloc(16)), /must be exactly 32 bytes/)
  assert.throws(() => buildBookingCommitmentMessage({
    programId, parentDeployer: deployer, automation, slotKey: 1n, dueAt: 500n, cutoffAt: 500n,
    venueUsdc, priceUsdc: 100n, callerRewardUsdc: 0n,
  }), /cutoffAt must be strictly after dueAt/)
  assert.throws(() => buildReceiptCommitmentMessage({
    programId, parentDeployer: deployer, automation, receiptHash, category: '  ',
    receiptAmountUsdc: 100n, expiresAt: 500n, claimantOwner: claimant, claimantUsdc, rewardUsdc: 10n, callerRewardUsdc: 0n,
  }), /category must be a non-empty string/)
  assert.throws(() => createSignedEd25519Instruction(null, bookingMsg), /Valid 64-byte Ed25519 signerKeypair/)
})

test('evaluateWorkItem detects due, early, missed deadline, underfunded, and already-completed work', () => {
  const booking = {
    kind: 'weekly_booking',
    dueAt: 1_000n,
    cutoffAt: 2_000n,
    priceUsdc: 2_000_000n,
    callerRewardUsdc: 100_000n,
  }

  assert.equal(
    evaluateWorkItem(booking, { nowSec: 1_500n, completionAccountExists: true, instanceUsdcBalance: 0n }).status,
    'already_completed',
  )
  assert.equal(
    evaluateWorkItem(booking, { nowSec: 999n, completionAccountExists: false, instanceUsdcBalance: 5_000_000n }).status,
    'not_due',
  )
  const missed = evaluateWorkItem(booking, { nowSec: 2_001n, completionAccountExists: false, instanceUsdcBalance: 5_000_000n })
  assert.equal(missed.status, 'missed_deadline')
  assert.equal(missed.alert, true)

  const underfunded = evaluateWorkItem(booking, { nowSec: 1_500n, completionAccountExists: false, instanceUsdcBalance: 2_050_000n })
  assert.equal(underfunded.status, 'underfunded')
  assert.equal(underfunded.alert, true)
  assert.equal(underfunded.shortfallUsdc, 50_000n)

  // Unpaid crank succeeds when balance covers payout alone
  const unpaidReady = evaluateWorkItem(booking, {
    nowSec: 1_500n,
    completionAccountExists: false,
    instanceUsdcBalance: 2_000_000n,
    claimReward: false,
  })
  assert.equal(unpaidReady.status, 'ready')
  assert.equal(unpaidReady.requiredUsdc, 2_000_000n)

  assert.throws(
    () => evaluateWorkItem({ kind: 'unknown' }, { nowSec: 1_500n, completionAccountExists: false, instanceUsdcBalance: 0n }),
    /Work item kind must be/,
  )
})

test('provider keeper reconciles uncertain submissions and independent crankers without duplicate retries, and alerts on shortfalls/deadlines', async () => {
  const keeper = Keypair.generate()
  const serviceAuthority = Keypair.generate()
  const deployer = Keypair.generate().publicKey
  const automation = Keypair.generate().publicKey
  const instanceAuthority = Keypair.generate().publicKey
  const instanceUsdc = Keypair.generate().publicKey
  const venueUsdc = Keypair.generate().publicKey
  const keeperUsdc = Keypair.generate().publicKey

  const makeItem = (slotKey, dueAt, cutoffAt, extras = {}) => {
    const msg = buildBookingCommitmentMessage({
      programId,
      parentDeployer: deployer,
      automation,
      slotKey,
      dueAt,
      cutoffAt,
      venueUsdc,
      priceUsdc: 2_000_000n,
      callerRewardUsdc: 100_000n,
    })
    return {
      kind: 'weekly_booking',
      parentDeployer: deployer,
      automation,
      instanceAuthority,
      instanceUsdc,
      venueUsdc,
      slotKey,
      dueAt,
      cutoffAt,
      priceUsdc: 2_000_000n,
      callerRewardUsdc: 100_000n,
      ed25519Instruction: createSignedEd25519Instruction(serviceAuthority, msg),
      ...extras,
    }
  }

  const slotCompletedByThirdParty = deriveSlotBookingPda(programId, deployer, 101n)
  const submittedTxs = []
  const alerts = []

  const connection = {
    getSignatureStatus: async sig => ({
      value: sig === 'confirmed-prior-sig' ? { err: null, confirmationStatus: 'confirmed' } : null,
    }),
    getAccountInfo: async pubkey => (pubkey.equals(slotCompletedByThirdParty) ? { data: Buffer.alloc(16) } : null),
  }

  const fakeIx = new TransactionInstruction({ programId, keys: [], data: Buffer.from([1, 2, 3]) })
  const providerProgram = {
    programId,
    methods: {
      crankWeeklyBooking: () => ({ accounts: () => ({ instruction: async () => fakeIx }) }),
    },
  }

  // 1. Uncertain prior submission that actually landed -> reconciled without resending
  const reconciled = await reconcileAndExecuteWorkItem({
    connection,
    providerProgram,
    keeperKeypair: keeper,
    keeperUsdc,
    item: makeItem(100n, 1_000n, 2_000n),
    nowSec: 1_500n,
    previousSignature: 'confirmed-prior-sig',
    readUsdcBalance: async () => 5_000_000n,
    submitTransaction: async tx => { submittedTxs.push(tx); return 'new-sig' },
  })
  assert.equal(reconciled.status, 'reconciled_completed')
  assert.equal(submittedTxs.length, 0)

  // 2. Recovery pass after downtime:
  //    - slot 101 already completed by an independent cranker -> skipped without tx
  //    - slot 102 missed deadline -> alert emitted, no tx
  //    - slot 103 due & funded -> executed by keeper
  const passResults = await runProviderKeeperPass({
    connection,
    providerProgram,
    keeperKeypair: keeper,
    keeperUsdc,
    items: [
      makeItem(101n, 1_000n, 2_000n),
      makeItem(102n, 500n, 1_200n),
      makeItem(103n, 1_400n, 2_500n),
    ],
    nowSec: 1_500n,
    onAlert: alert => alerts.push(alert),
    readUsdcBalance: async () => 2_500_000n,
    submitTransaction: async tx => { submittedTxs.push(tx); return 'keeper-recovery-sig' },
  })

  assert.equal(passResults[0].outcome.status, 'already_completed')
  assert.equal(passResults[1].outcome.status, 'missed_deadline')
  assert.equal(passResults[2].outcome.status, 'executed')
  assert.equal(passResults[2].outcome.signature, 'keeper-recovery-sig')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].decision.status, 'missed_deadline')
  assert.equal(submittedTxs.length, 1)

  // Escalates on missing required arguments
  await assert.rejects(
    reconcileAndExecuteWorkItem({ connection: null, providerProgram, keeperKeypair: keeper, keeperUsdc, item: makeItem(104n, 1_000n, 2_000n) }),
    /connection is required/,
  )
})
