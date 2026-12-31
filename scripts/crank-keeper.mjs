import { rolloverOperator, chainSeconds } from '../apps/shared/rollover-operator.ts';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as anchor from '@coral-xyz/anchor';
import BN from 'bn.js';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rpcUrl = process.env.COMFI_RPC_URL ?? process.env.COMFI_LOCALNET_RPC ?? 'http://127.0.0.1:8899';
const programId = new PublicKey('3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP');
const localnetDirectory = resolve(process.env.COMFI_LOCALNET_STATE_DIR ?? resolve(root, '.localnet'));
const isOnce = process.argv.includes('--once');
const pollIntervalMs = Number(process.env.COMFI_CRANK_INTERVAL_MS ?? 5000);

const connection = new Connection(rpcUrl, 'confirmed');

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function loadKeypair(name, fallback) {
  await mkdir(localnetDirectory, { recursive: true });
  const path = resolve(localnetDirectory, `${name}.json`);
  const stored = await readJson(path, null);
  if (stored) return Keypair.fromSecretKey(Uint8Array.from(stored));
  const next = fallback ?? Keypair.generate();
  await writeFile(path, JSON.stringify(Array.from(next.secretKey)), 'utf8');
  return next;
}

async function ensureFunded(wallet, minLamports = LAMPORTS_PER_SOL) {
  const balance = await connection.getBalance(wallet.publicKey);
  if (balance < minLamports) {
    try {
      const sig = await connection.requestAirdrop(wallet.publicKey, 2 * LAMPORTS_PER_SOL);
      await connection.confirmTransaction(sig, 'confirmed');
    } catch (error) {
      throw new Error('Cranker needs SOL for rent and fees', { cause: error });
    }
  }
}

import {
  getPoolTiming,
  calculateRequiredVotes,
  isProposalPassed,
  shouldResolveProposal,
  traverseMemberChain,
  buildRolloverRemainingAccounts,
  crankBoundary,
  DEFAULT_CHUNK_SIZE,
  parseExecutionMode,
} from '../apps/testing/src/backend/localnet.ts';

export {
  getPoolTiming,
  calculateRequiredVotes,
  isProposalPassed,
  shouldResolveProposal,
  traverseMemberChain,
  buildRolloverRemainingAccounts,
  DEFAULT_CHUNK_SIZE,
  parseExecutionMode,
};

export async function processPoolCycleRoll(program, poolItem, cranker, options = {}) {
  if (!poolItem || !poolItem.account) {
    throw new Error('poolItem with account is required for processPoolCycleRoll');
  }

  const poolPubkey = poolItem.publicKey;
  const pool = poolItem.account;

  if (pool.isClosing && !pool.scanningWithdrawals) return { rolled: false, reason: 'closed' };
  const timing = getPoolTiming(pool);
  const nowSec = options.nowSec ?? (program
    ? await chainSeconds(program.provider.connection)
    : Math.floor(Date.now() / 1000));
  const win = pool.ballot?.winningDeadline;
  const pending = win?.gtn(0) && win.lte(new BN(nowSec));

  if (!pending && !pool.scanningWithdrawals && !timing.isResuming && nowSec < timing.nextStart.toNumber()) {
    return { rolled: false, reason: 'cycle_not_elapsed', nextStart: timing.nextStart.toNumber() };
  }

  if (options.dryRun) return { rolled: false, reason: 'dry_run', timing, pending };
  if (!program) throw new Error('Program is required to execute cycle roll');
  if (!cranker) {
    throw new Error('Cranker signer is required to execute cycle roll');
  }

  const result = await crankBoundary(program, poolPubkey, cranker, pool, {
    chunkSize: options.chunkSize, allChunks: options.allChunks, maxBatches: options.maxBatches,
    connection: options.skipBalanceCheck ? undefined : options.connection ?? program.provider.connection,
  });
  return { rolled: result.published, ...result };
}

// Payments and retry votes use independent transactions. A failed provider
// or frozen token account is reported and cannot suppress another pool.
export async function runKeeperCycle(program, cranker) {
  const pools = await program.account.pool.all();
  const errors = [];
  let rolledCount = 0;
  for (const item of pools) {
    const key = item.publicKey.toBase58();
    const op = rolloverOperator(program, item.publicKey, cranker);
    const report = (operation, error) => {
      const message = key + ' ' + operation + ' ' + String(error);
      console.error('[Keeper]', message);
      errors.push(message);
    };
    try {
      const result = await processPoolCycleRoll(program, item, cranker);
      if (result.rolled) rolledCount++;
      for (const failure of result.errors ?? []) report('provider', failure);
      if (!result.reason) console.log('[Keeper] boundary', key, result);
    } catch (error) {
      report('boundary', error);
    }
    try {
      const { c } = await op.snapshot();
      if (!c.outstanding.isZero() || !c.rebateReserve.isZero()) {
        for (const entry of await op.payments()) {
          if (entry.error) report('payment ' + (entry.index ?? 'rebate ' + entry.transition), entry.error);
          else console.log('[Keeper] payment', key, entry);
        }
      }
    } catch (error) {
      report('payment journal', error);
    }
    try {
      const { p, schedule, now, c } = await op.snapshot();
      if (schedule.sealed || schedule.won || !c.owner.open || p.isLocked) continue;
      const timing = getPoolTiming(p);
      if (timing.nextStart.lte(new BN(now))) continue;
      const status = await op.status();
      for (const q of status.proposals) {
        if (q.successorDue === null || q.successor !== null || timing.currentCycle.lt(new BN(q.successorDue))) continue;
        try {
          const result = await op.successor(new PublicKey(q.address));
          console.log('[Keeper] successor', q.address, result);
        } catch (error) {
          report('successor ' + q.id, error);
        }
      }
    } catch (error) {
      report('retry votes', error);
    }
  }
  return { totalPools: pools.length, rolledCount, errors };
}

async function main() {
  console.log(`[Keeper] Starting Comfi Crank Keeper service on ${rpcUrl}...`);

  const cranker = await loadKeypair('cranker');
  await ensureFunded(cranker);

  const idlPath = resolve(root, 'target/idl/comfi.json');
  const idl = await readJson(idlPath, null);
  if (!idl) {
    throw new Error(`IDL not found at ${idlPath}. Please run anchor build first.`);
  }

  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(cranker), { commitment: 'confirmed' });
  const program = new anchor.Program(idl, provider);

  console.log(`[Keeper] Cranker wallet: ${cranker.publicKey.toBase58()}`);

  if (isOnce) {
    const summary = await runKeeperCycle(program, cranker);
    if (summary.errors.length) process.exitCode = 1;
    console.log(`[Keeper] Single pass completed: checked ${summary.totalPools} pools, rolled ${summary.rolledCount}.`);
    return;
  }

  console.log(`[Keeper] Polling pools every ${pollIntervalMs}ms... (Press Ctrl+C to stop)`);
  let running = true;
  process.on('SIGINT', () => {
    console.log('\n[Keeper] Shutting down keeper...');
    running = false;
    process.exit(0);
  });

  while (running) {
    try {
      await runKeeperCycle(program, cranker);
    } catch (error) {
      console.error('[Keeper] Error during cycle pass:', error);
    }
    await new Promise((res) => setTimeout(res, pollIntervalMs));
  }
}

// Only invoke main when run directly as CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('[Keeper] Fatal error:', err);
    process.exit(1);
  });
}
