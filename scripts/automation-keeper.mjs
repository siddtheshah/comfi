import { createHash } from 'node:crypto';
import BN from 'bn.js';
import {
  Ed25519Program,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { getAccount } from '@solana/spl-token';

export const BOOKING_COMMITMENT_DOMAIN = Buffer.from('comfi:ref-auto:weekly-booking:v1\0');
export const RECEIPT_COMMITMENT_DOMAIN = Buffer.from('comfi:ref-auto:receipt-reward:v1\0');
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

function toPubkey(value, label) {
  if (!value) throw new Error(`Missing ${label}`);
  return value instanceof PublicKey ? value : new PublicKey(value);
}

function u64Le(value, label) {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < 0n || big > (1n << 64n) - 1n) {
    throw new Error(`Invalid u64 for ${label}`);
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(big, 0);
  return buf;
}

function i64Le(value, label) {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < -(1n << 63n) || big > (1n << 63n) - 1n) {
    throw new Error(`Invalid i64 for ${label}`);
  }
  const buf = Buffer.alloc(8);
  buf.writeBigInt64LE(big, 0);
  return buf;
}

function toBytes32(value, label) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (buf.length !== 32) {
    throw new Error(`${label} must be exactly 32 bytes`);
  }
  return buf;
}

export function deriveSlotBookingPda(providerProgram, parentDeployer, slotKey) {
  const program = toPubkey(providerProgram, 'providerProgram');
  const deployer = toPubkey(parentDeployer, 'parentDeployer');
  const slot = BigInt(slotKey);
  if (slot <= 0n) throw new Error('slotKey must be positive');
  return PublicKey.findProgramAddressSync(
    [Buffer.from('slot_booking'), deployer.toBuffer(), u64Le(slot, 'slotKey')],
    program,
  )[0];
}

export function deriveReceiptClaimPda(providerProgram, automation, receiptHash) {
  const program = toPubkey(providerProgram, 'providerProgram');
  const autoKey = toPubkey(automation, 'automation');
  const hash = toBytes32(receiptHash, 'receiptHash');
  return PublicKey.findProgramAddressSync(
    [Buffer.from('receipt_claim'), autoKey.toBuffer(), hash],
    program,
  )[0];
}

export function buildBookingCommitmentMessage({
  programId,
  parentDeployer,
  automation,
  slotKey,
  dueAt,
  cutoffAt,
  venueUsdc,
  priceUsdc,
  callerRewardUsdc,
}) {
  const slot = BigInt(slotKey);
  const due = BigInt(dueAt);
  const cutoff = BigInt(cutoffAt);
  const price = BigInt(priceUsdc);
  const reward = BigInt(callerRewardUsdc);
  if (slot <= 0n) throw new Error('slotKey must be positive');
  if (cutoff <= due) throw new Error('cutoffAt must be strictly after dueAt');
  if (price <= 0n) throw new Error('priceUsdc must be positive');
  if (reward < 0n) throw new Error('callerRewardUsdc cannot be negative');

  return Buffer.concat([
    BOOKING_COMMITMENT_DOMAIN,
    toPubkey(programId, 'programId').toBuffer(),
    toPubkey(parentDeployer, 'parentDeployer').toBuffer(),
    toPubkey(automation, 'automation').toBuffer(),
    u64Le(slot, 'slotKey'),
    i64Le(due, 'dueAt'),
    i64Le(cutoff, 'cutoffAt'),
    toPubkey(venueUsdc, 'venueUsdc').toBuffer(),
    u64Le(price, 'priceUsdc'),
    u64Le(reward, 'callerRewardUsdc'),
  ]);
}

export function buildReceiptCommitmentMessage({
  programId,
  parentDeployer,
  automation,
  receiptHash,
  category,
  receiptAmountUsdc,
  expiresAt,
  claimantOwner,
  claimantUsdc,
  rewardUsdc,
  callerRewardUsdc,
}) {
  if (typeof category !== 'string' || !category.trim()) {
    throw new Error('category must be a non-empty string');
  }
  const receiptAmount = BigInt(receiptAmountUsdc);
  const reward = BigInt(rewardUsdc);
  const callerReward = BigInt(callerRewardUsdc);
  if (receiptAmount <= 0n) throw new Error('receiptAmountUsdc must be positive');
  if (reward <= 0n) throw new Error('rewardUsdc must be positive');
  if (callerReward < 0n) throw new Error('callerRewardUsdc cannot be negative');

  const categoryHash = createHash('sha256').update(category, 'utf8').digest();
  return Buffer.concat([
    RECEIPT_COMMITMENT_DOMAIN,
    toPubkey(programId, 'programId').toBuffer(),
    toPubkey(parentDeployer, 'parentDeployer').toBuffer(),
    toPubkey(automation, 'automation').toBuffer(),
    toBytes32(receiptHash, 'receiptHash'),
    categoryHash,
    u64Le(receiptAmount, 'receiptAmountUsdc'),
    i64Le(expiresAt, 'expiresAt'),
    toPubkey(claimantOwner, 'claimantOwner').toBuffer(),
    toPubkey(claimantUsdc, 'claimantUsdc').toBuffer(),
    u64Le(reward, 'rewardUsdc'),
    u64Le(callerReward, 'callerRewardUsdc'),
  ]);
}

export function createSignedEd25519Instruction(signerKeypair, message) {
  if (!signerKeypair?.secretKey || signerKeypair.secretKey.length !== 64) {
    throw new Error('Valid 64-byte Ed25519 signerKeypair is required');
  }
  const msgBytes = Uint8Array.from(message);
  if (!msgBytes.length) throw new Error('Commitment message cannot be empty');
  return Ed25519Program.createInstructionWithPrivateKey({
    privateKey: signerKeypair.secretKey,
    message: msgBytes,
  });
}

export function evaluateWorkItem(item, { nowSec, completionAccountExists, instanceUsdcBalance, claimReward = true }) {
  if (!item || (item.kind !== 'weekly_booking' && item.kind !== 'receipt_reward')) {
    throw new Error('Work item kind must be weekly_booking or receipt_reward');
  }
  if (typeof nowSec !== 'number' && typeof nowSec !== 'bigint') {
    throw new Error('nowSec is required');
  }
  const now = BigInt(nowSec);
  const available = BigInt(instanceUsdcBalance);
  if (available < 0n) throw new Error('instanceUsdcBalance cannot be negative');

  if (completionAccountExists) {
    return { status: 'already_completed', alert: false, reason: 'on_chain_record_present' };
  }

  const payout = BigInt(item.kind === 'weekly_booking' ? item.priceUsdc : item.rewardUsdc);
  const callerReward = claimReward ? BigInt(item.callerRewardUsdc ?? 0n) : 0n;
  if (payout <= 0n || callerReward < 0n) {
    throw new Error('Work item payout must be positive and caller reward non-negative');
  }
  const requiredUsdc = payout + callerReward;

  if (item.kind === 'weekly_booking') {
    const dueAt = BigInt(item.dueAt);
    const cutoffAt = BigInt(item.cutoffAt);
    if (cutoffAt <= dueAt) throw new Error('cutoffAt must be strictly after dueAt');
    if (now < dueAt) {
      return { status: 'not_due', alert: false, dueAt, nowSec: now };
    }
    if (now > cutoffAt) {
      return { status: 'missed_deadline', alert: true, deadline: cutoffAt, nowSec: now };
    }
  } else {
    const expiresAt = BigInt(item.expiresAt);
    if (now > expiresAt) {
      return { status: 'missed_deadline', alert: true, deadline: expiresAt, nowSec: now };
    }
  }

  if (available < requiredUsdc) {
    return {
      status: 'underfunded',
      alert: true,
      requiredUsdc,
      availableUsdc: available,
      shortfallUsdc: requiredUsdc - available,
    };
  }

  return { status: 'ready', alert: false, requiredUsdc };
}

export function workItemRecordPda(providerProgramId, item) {
  if (item.kind === 'weekly_booking') {
    return deriveSlotBookingPda(providerProgramId, item.parentDeployer, item.slotKey);
  }
  if (item.kind === 'receipt_reward') {
    return deriveReceiptClaimPda(providerProgramId, item.automation, item.receiptHash);
  }
  throw new Error('Unsupported work item kind');
}

export async function reconcileAndExecuteWorkItem({
  connection,
  providerProgram,
  keeperKeypair,
  keeperUsdc,
  item,
  nowSec,
  claimReward = true,
  previousSignature = null,
  onAlert = null,
  readUsdcBalance = null,
  submitTransaction = null,
}) {
  if (!connection) throw new Error('connection is required');
  if (!providerProgram?.programId) throw new Error('providerProgram is required');
  if (!keeperKeypair?.publicKey) throw new Error('keeperKeypair is required');

  const recordPda = workItemRecordPda(providerProgram.programId, item);

  // Reconcile uncertain prior submissions against both signature status and canonical completion PDA before retrying.
  if (previousSignature) {
    const statusResp = await connection.getSignatureStatus(previousSignature, { searchTransactionHistory: true });
    const sigStatus = statusResp?.value;
    if (sigStatus && !sigStatus.err && (sigStatus.confirmationStatus === 'confirmed' || sigStatus.confirmationStatus === 'finalized')) {
      return {
        status: 'reconciled_completed',
        signature: previousSignature,
        recordPda: recordPda.toBase58(),
      };
    }
  }

  const existingRecord = await connection.getAccountInfo(recordPda, 'confirmed');
  const currentTime = nowSec ?? BigInt(Math.floor(Date.now() / 1000));
  const instanceUsdcKey = toPubkey(item.instanceUsdc, 'item.instanceUsdc');
  const balance = existingRecord
    ? 0n
    : readUsdcBalance
      ? BigInt(await readUsdcBalance(instanceUsdcKey))
      : (await getAccount(connection, instanceUsdcKey, 'confirmed')).amount;

  const decision = evaluateWorkItem(item, {
    nowSec: currentTime,
    completionAccountExists: Boolean(existingRecord),
    instanceUsdcBalance: balance,
    claimReward,
  });

  if (decision.alert && typeof onAlert === 'function') {
    onAlert({ item, decision, recordPda: recordPda.toBase58() });
  }
  if (decision.status !== 'ready') {
    return { ...decision, recordPda: recordPda.toBase58() };
  }

  const rewardEnabled = claimReward && BigInt(item.callerRewardUsdc ?? 0n) > 0n;
  const crankerUsdcKey = rewardEnabled ? toPubkey(keeperUsdc, 'keeperUsdc') : null;
  if (!item.ed25519Instruction) {
    throw new Error('item.ed25519Instruction is required to submit a permissionless crank');
  }

  let crankIx;
  if (item.kind === 'weekly_booking') {
    crankIx = await providerProgram.methods
      .crankWeeklyBooking(
        new BN(item.slotKey.toString()),
        new BN(item.dueAt.toString()),
        new BN(item.cutoffAt.toString()),
        claimReward,
      )
      .accounts({
        cranker: keeperKeypair.publicKey,
        automation: toPubkey(item.automation, 'item.automation'),
        parentDeployer: toPubkey(item.parentDeployer, 'item.parentDeployer'),
        slotBooking: recordPda,
        instanceAuthority: toPubkey(item.instanceAuthority, 'item.instanceAuthority'),
        instanceUsdc: instanceUsdcKey,
        venueUsdc: toPubkey(item.venueUsdc, 'item.venueUsdc'),
        crankerUsdc: crankerUsdcKey,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  } else {
    crankIx = await providerProgram.methods
      .crankReceiptReward(
        [...toBytes32(item.receiptHash, 'item.receiptHash')],
        item.category,
        new BN(item.receiptAmountUsdc.toString()),
        new BN(item.expiresAt.toString()),
        claimReward,
      )
      .accounts({
        cranker: keeperKeypair.publicKey,
        automation: toPubkey(item.automation, 'item.automation'),
        parentDeployer: toPubkey(item.parentDeployer, 'item.parentDeployer'),
        claimRecord: recordPda,
        instanceAuthority: toPubkey(item.instanceAuthority, 'item.instanceAuthority'),
        instanceUsdc: instanceUsdcKey,
        claimantUsdc: toPubkey(item.claimantUsdc, 'item.claimantUsdc'),
        crankerUsdc: crankerUsdcKey,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  const tx = new Transaction().add(item.ed25519Instruction, crankIx);
  const signature = submitTransaction
    ? await submitTransaction(tx, [keeperKeypair])
    : await sendAndConfirmTransaction(connection, tx, [keeperKeypair], {
        commitment: 'confirmed',
        preflightCommitment: 'confirmed',
      });

  return {
    status: 'executed',
    signature,
    recordPda: recordPda.toBase58(),
    requiredUsdc: decision.requiredUsdc,
  };
}

export async function runProviderKeeperPass({
  connection,
  providerProgram,
  keeperKeypair,
  keeperUsdc,
  items,
  nowSec,
  claimReward = true,
  onAlert = null,
  readUsdcBalance = null,
  submitTransaction = null,
}) {
  if (!Array.isArray(items)) throw new Error('items array is required');
  const results = [];
  for (const item of items) {
    const outcome = await reconcileAndExecuteWorkItem({
      connection,
      providerProgram,
      keeperKeypair,
      keeperUsdc,
      item,
      nowSec,
      claimReward,
      previousSignature: item.previousSignature ?? null,
      onAlert,
      readUsdcBalance,
      submitTransaction,
    });
    results.push({ item, outcome });
  }
  return results;
}
