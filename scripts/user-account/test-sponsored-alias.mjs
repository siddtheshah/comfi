import assert from 'node:assert/strict';
import { exerciseSponsorApi } from './exercise-sponsor-api.mjs';
import { getAccount } from '@solana/spl-token';

export async function testSponsoredAlias(program, {
  quoteAuthority, memberWallet, global, pool, member, vault, treasuryUsdc, userUsdc,
}) {
  const { connection, wallet } = program.provider;
  const config = await program.account.globalConfig.fetch(global);
  assert(config.quoteAuthority.equals(quoteAuthority.publicKey));

  const charge = 100_000n;
  const blockTime = await connection.getBlockTime(await connection.getSlot('confirmed'));
  assert(blockTime > 0, 'Expected a positive block time for the local validator');

  const startedMember = await program.account.member.fetch(member);
  const initialVault = (await getAccount(connection, vault, 'confirmed')).amount;
  const initialTreasury = (await getAccount(connection, treasuryUsdc, 'confirmed')).amount;
  const { receipt, alias, encryption, prepare } = await exerciseSponsorApi(program, {
    quoteAuthority, memberWallet, pool, member, vault, treasuryUsdc, blockTime, charge,
  });
  const updatedMember = await program.account.member.fetch(member);
  assert.deepEqual(updatedMember.encryptionPublicKey, encryption);
  assert.deepEqual(updatedMember.aliasHash, alias);
  assert.equal(updatedMember.aliasVersion, startedMember.aliasVersion + 1);
  assert.equal(updatedMember.actionAllowanceUsed.toString(), charge.toString());
  assert(await connection.getAccountInfo(receipt, 'confirmed'));
  assert.equal((await getAccount(connection, vault, 'confirmed')).amount, initialVault - charge);
  assert.equal((await getAccount(connection, treasuryUsdc, 'confirmed')).amount, initialTreasury + charge);

  await program.methods.leavePool().accounts({
    user: memberWallet, global, pool, member, prevMember: null, userUsdc, vault,
  }).rpc();
  assert.deepEqual((await program.account.member.fetch(member)).status, { leaving: {} });

  // Submit the expired quote to the validator so the rollback is observable.
  const inactiveUpdate = await prepare({ issued: blockTime - 180 });
  const accounts = [pool, member, vault, treasuryUsdc, inactiveUpdate.receipt];
  const before = await connection.getMultipleAccountsInfo(accounts, 'confirmed');
  assert.equal(before.at(-1), null);
  const tx = inactiveUpdate.tx;
  const blockhash = await connection.getLatestBlockhash('confirmed');
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = blockhash.blockhash;
  const signed = await wallet.signTransaction(tx);
  const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: true });
  let status = null;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const current = (await connection.getSignatureStatuses([signature])).value[0];
    if (current && ['confirmed', 'finalized'].includes(current.confirmationStatus)) {
      status = current;
      break;
    }
    if (await connection.getBlockHeight('confirmed') > blockhash.lastValidBlockHeight) {
      throw new Error(`Rejected transaction confirmation expired: ${signature}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert(status?.err, 'Expected the validator to reject the sponsored alias update');
  const failed = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  assert(failed?.meta?.logMessages, 'Expected program logs for the rejected transaction');
  assert.match(failed.meta.logMessages.join('\n'), /Error Code: MemberNotActive\./);
  assert.deepEqual(await connection.getMultipleAccountsInfo(accounts, 'confirmed'), before);
}
