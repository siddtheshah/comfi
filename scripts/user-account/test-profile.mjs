// Exercise the same passcode authenticator/client used by the UI on real localnet (or explicitly opted-in devnet).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Connection, Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { requireTestRpc } from './client.mjs';
import {
  accountAddresses, authorizeProfileWallet, authenticator, approvalExpiry, creationTransaction, fetchUserAccount, hex,
  newCredential, openCredential, profileTransaction, sealCredential, sha256,
} from '../../apps/web/src/user-account.ts';

let rawRpcUrl;
let payerPath;
let allowDevnet = false;
for (const arg of process.argv.slice(2)) {
  if (arg === '--allow-devnet') { allowDevnet = true; continue; }
  if (arg.startsWith('--payer=')) { payerPath = arg.slice('--payer='.length); continue; }
  if (arg.startsWith('--rpc-url=')) { rawRpcUrl = arg.slice('--rpc-url='.length); continue; }
  if (!arg.startsWith('--') && !rawRpcUrl) { rawRpcUrl = arg; continue; }
  throw new Error(`Unsupported argument: ${arg}`);
}
const rpcUrl = requireTestRpc(rawRpcUrl ?? 'http://127.0.0.1:18899', { allowDevnet });
const connection = new Connection(rpcUrl, 'confirmed');
const wallet = Keypair.generate();
async function confirm(signature, latest) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const status = (await connection.getSignatureStatuses([signature])).value[0];
    if (status) {
      assert.equal(status.err, null, `Transaction failed: ${JSON.stringify(status.err)}`);
      if (['confirmed', 'finalized'].includes(status.confirmationStatus)) return signature;
    }
    if (latest && await connection.getBlockHeight('confirmed') > latest.lastValidBlockHeight) throw new Error('Transaction blockhash expired');
    await new Promise(resolve => setTimeout(resolve, allowDevnet ? 1000 : 250));
  }
  throw new Error('Transaction confirmation timed out');
}
if (payerPath) {
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(payerPath, 'utf8'))));
  const latest = await connection.getLatestBlockhash('confirmed');
  const fundTx = new Transaction().add(SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: wallet.publicKey,
    lamports: 50_000_000,
  }));
  fundTx.recentBlockhash = latest.blockhash;
  fundTx.feePayer = payer.publicKey;
  fundTx.sign(payer);
  await confirm(await connection.sendRawTransaction(fundTx.serialize(), { preflightCommitment: 'confirmed' }), latest);
} else {
  const funded = await connection.requestAirdrop(wallet.publicKey, 2_000_000_000);
  await confirm(funded);
}
async function send(transaction, signers = [wallet]) {
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = latest.blockhash;
  transaction.feePayer = wallet.publicKey;
  transaction.sign(...signers);
  assert(transaction.serialize().length <= 1232, 'Account transaction exceeds packet budget');
  return confirm(await connection.sendRawTransaction(transaction.serialize(), { preflightCommitment: 'confirmed' }), latest);
}
const credential = await newCredential(wallet.publicKey);
const encrypted = await sealCredential(credential, 'test browser passcode', 'profile-workflow');
await assert.rejects(() => openCredential(encrypted, 'incorrect passcode', 'profile-workflow'), /Incorrect passcode/);
const auth = await authenticator(await openCredential(encrypted, 'test browser passcode', 'profile-workflow'));
const { user } = await accountAddresses(auth, wallet.publicKey);
const setup = {
  operation: 'create', profile: user.toBase58(), wallet: wallet.publicKey.toBase58(),
  network: 'localnet', walletMode: 'in-browser', consent: 'create-app-wallet',
};
const created = allowDevnet
  ? await send(await creationTransaction(auth, wallet.publicKey, await approvalExpiry(connection)))
  : (await authorizeProfileWallet(connection, auth, setup, send)).signature;
if (!allowDevnet) {
  const recovered = await authorizeProfileWallet(connection, auth, setup, () => assert.fail('Duplicate creation'));
  assert.equal(recovered.account.address, setup.profile);
}
const before = await fetchUserAccount(connection, auth, wallet.publicKey);
assert(before && before.nextSequence === 1n);
const reference = await sha256(new TextEncoder().encode('Profile update from the browser client'));
const update = () => profileTransaction(auth, wallet.publicKey, before, reference, approvalTime);
const approvalTime = await approvalExpiry(connection);
const rejected = [];
async function reject(name, transaction, pattern, signers) {
  if (allowDevnet) await new Promise(resolve => setTimeout(resolve, 750));
  await assert.rejects(() => send(transaction, signers), pattern);
  assert.deepEqual(await fetchUserAccount(connection, auth, wallet.publicKey), before, 'Rejected update changed account state');
  rejected.push(name);
}
const noProof = await update(); noProof.instructions.shift();
await reject('missing authenticator proof', noProof, /MissingPasskeyProof/);
const changed = await update(); changed.instructions[1].data[8] ^= 1;
await reject('profile field substitution', changed, /InvalidClientData/);
await reject('expired approval', await profileTransaction(auth, wallet.publicKey, before, reference, approvalTime - 1000n), /InvalidExpiry/);
await reject('wrong sequence', await profileTransaction(auth, wallet.publicKey, { ...before, nextSequence: 0n }, reference, approvalTime), /InvalidSequence/);
const damaged = await update(); damaged.instructions[0].data[16] ^= 1;
await reject('invalid P-256 signature', damaged, /custom program error|signature|Signature|Verification|verify/);
const other = await authenticator({ ...await newCredential(wallet.publicKey), userId: credential.userId, credentialId: credential.credentialId });
await reject('unrelated authenticator', await profileTransaction(other, wallet.publicKey, before, reference, approvalTime), /InvalidPasskeyProof/);
const differentWallet = Keypair.generate();
const wrongWallet = await update(); wrongWallet.instructions[1].keys[0].pubkey = differentWallet.publicKey;
await reject('unlinked base wallet', wrongWallet, /ConstraintSeeds|ConstraintHasOne/, [wallet, differentWallet]);
const missingWallet = await update(); missingWallet.instructions[1].keys[0].pubkey = differentWallet.publicKey;
await reject('missing wallet signature', missingWallet, /Signature verification failed|Missing signature/);
const replay = await update();
const updatedSignature = await send(await update());
const after = await fetchUserAccount(connection, auth, wallet.publicKey);
assert.equal(after.nextSequence, 2n);
assert.equal(after.profileReference, hex(reference));
await assert.rejects(() => send(replay), /InvalidSequence/);
assert.deepEqual(await fetchUserAccount(connection, auth, wallet.publicKey), after);
rejected.push('approval replay');
console.log(JSON.stringify({ user: after.address, created, updatedSignature, nextSequence: after.nextSequence.toString(), negativeChecks: rejected }, null, 2));

// Keep this test-only authorization path off public clusters.
if (!allowDevnet) {
  const target = Keypair.generate();
  const linkSetup = {
    operation: 'link', profile: setup.profile, wallet: target.publicKey.toBase58(),
    network: 'localnet', linkedWallet: setup.wallet, walletMode: 'phantom', consent: 'link-external',
  };
  const signers = [wallet, target];
  const replacement = Keypair.generate();
  const { walletLink: replacementLink } = await accountAddresses(auth, replacement.publicKey);
  const { walletLink } = await accountAddresses(auth, target.publicKey);
  async function rejectLink(name, mutate, pattern, required = signers) {
    await assert.rejects(() => authorizeProfileWallet(connection, auth, linkSetup, tx => {
      mutate(tx, tx.instructions[1]);
      return send(tx, required);
    }), pattern);
    assert.deepEqual(await fetchUserAccount(connection, auth, wallet.publicKey), after);
    assert.equal(await connection.getAccountInfo(walletLink, 'confirmed'), null);
    console.log('Rejected link as expected:', name);
  }
  await rejectLink('missing new wallet signature', () => {}, /Missing signature/, [wallet]);
  await rejectLink('missing linked wallet signature', () => {}, /Missing signature/, [target]);
  await rejectLink('unsigned new wallet meta', (_, ix) => { ix.keys[1].isSigner = false; }, /AccountNotSigner/, [wallet]);
  await rejectLink('missing passkey', tx => tx.instructions.shift(), /MissingPasskeyProof/);
  await rejectLink('expired', (_, ix) => ix.data.writeBigInt64LE(1n, 16), /InvalidExpiry/);
  await rejectLink('stale sequence', (_, ix) => ix.data.writeBigUInt64LE(1n, 8), /InvalidSequence/);
  await rejectLink('wrong account', (_, ix) => { ix.keys[3].pubkey = replacement.publicKey; }, /AccountNotInitialized/);
  await rejectLink('substituted wallet with valid signature', (_, ix) => {
    ix.keys[1].pubkey = replacement.publicKey;
    ix.keys[6].pubkey = replacementLink;
  }, /InvalidClientData/, [wallet, replacement]);
  assert.equal(await connection.getAccountInfo(replacementLink, 'confirmed'), null);

  // Exercise a successful submission with a lost response, then reopen the encrypted backup.
  let replayTx;
  await assert.rejects(() => authorizeProfileWallet(connection, auth, linkSetup, async tx => {
    await send(tx, signers);
    replayTx = tx;
    throw new Error('Lost confirmation');
  }), { message: 'Lost confirmation' });
  const restored = await authenticator(await openCredential(encrypted, 'test browser passcode', 'profile-workflow'));
  const verified = await authorizeProfileWallet(connection, restored, linkSetup, () => assert.fail('Duplicate submission'));
  assert.deepEqual(verified.account, { ...after, nextSequence: 3n, authorityRevision: 1n });
  assert.deepEqual(await fetchUserAccount(connection, auth, wallet.publicKey), verified.account);
  const header = (await connection.getAccountInfo(user, 'confirmed')).data;
  assert.equal(header.readUInt16LE(41), 2);
  assert.equal(header.readBigUInt64LE(53), 1n);
  // Force a different signature even if the blockhash has not changed.
  replayTx.instructions[1].keys[1].isWritable = true;
  await assert.rejects(() => send(replayTx, signers), /already in use|AccountDiscriminatorAlreadySet|InvalidSequence/);
  assert.deepEqual(await fetchUserAccount(connection, auth, target.publicKey), verified.account);
  // New app wallets use the same setup action, including when the user already has a profile.
  for (let count = 3; count <= 9; count++) {
    const app = Keypair.generate();
    const attach = () => authorizeProfileWallet(connection, restored, {
      ...linkSetup, walletMode: 'in-browser', consent: 'create-app-wallet', wallet: app.publicKey.toBase58(),
    }, tx => send(tx, [wallet, app]));
    if (count === 9) {
      await assert.rejects(attach, /WalletLimit/);
      assert.equal(await connection.getAccountInfo((await accountAddresses(auth, app.publicKey)).walletLink, 'confirmed'), null);
    } else {
      const linked = await attach();
      assert.equal(linked.account.authorityRevision, BigInt(count - 1));
      assert.equal(linked.account.profileReference, after.profileReference);
    }
  }
  console.log('Verified both signatures, passkey approval, encrypted recovery, confirmed link, retry and replay rejection.');
}
