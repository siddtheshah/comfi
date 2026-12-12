import assert from 'node:assert/strict';
import { Ed25519Program, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import {
  aliasActionDigest, buildSponsoredAliasTransaction, createSponsorApi, Ed25519QuoteSigner,
  InMemorySponsorPolicyRepository, SponsorQuoteService,
} from '@comfi/sponsor-api';

export async function exerciseSponsorApi(program, { quoteAuthority, memberWallet, pool, member, vault, treasuryUsdc, blockTime, charge }) {
  const policies = new InMemorySponsorPolicyRepository();
  const state = await program.account.pool.fetch(pool);
  policies.upsertPool({
    pool: pool.toBase58(), treasuryUsdcAccount: treasuryUsdc.toBase58(),
    actionAllowanceRemainingAtomicByMember: { [member]: state.actionAllowancePerCycle.toString() },
    actionChargeCapAtomicByKind: { set_alias: state.maxSponsoredActionCharge.toString() },
  });
  const alias = Buffer.alloc(32, 1);
  const encryption = Buffer.alloc(32, 2);
  async function prepare({ authority = quoteAuthority, programId = program.programId, issued = blockTime, nextQuoteId } = {}) {
    const api = createSponsorApi(new SponsorQuoteService({
      programId: programId.toBase58(), policies, nextQuoteId,
      signer: new Ed25519QuoteSigner(authority.secretKey.slice(0, 32)),
      now: () => new Date(issued * 1000),
      actionPricing: { chargeFor: () => charge.toString() },
      enrollmentPricing: { quoteCapacityIncrease() { throw new Error('Unsupported'); } },
    }));
    const response = await api({ method: 'POST', path: '/v1/quotes/actions', body: {
      pool: pool.toBase58(), member: member.toBase58(), action: 'set_alias', actionDigest: aliasActionDigest(alias, encryption),
    } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const tx = buildSponsoredAliasTransaction(response.body,
      { programId, memberWallet, vault, quoteAuthority: authority.publicKey }, alias, encryption);
    return { tx, id: response.body.quoteId, receipt: tx.instructions[1].keys[7].pubkey };
  }
  const { connection, wallet } = program.provider;
  async function reject(tx, pattern) {
    tx.feePayer = wallet.publicKey;
    const result = await connection.simulateTransaction(tx);
    assert(result.value.err, 'Expected sponsored transaction rejection');
    assert.match(result.value.logs.join('\n'), pattern);
  }
  const active = await prepare();
  for (const offset of [64, 32]) {
    const [verify, update] = active.tx.instructions;
    const data = Buffer.from(update.data);
    data[data.length - offset] ^= 1;
    await reject(new Transaction().add(verify, { ...update, data }), /InvalidQuoteSignature/);
  }
  await reject((await prepare({ authority: Keypair.generate() })).tx, /InvalidQuoteSignature/);
  // Sign the same quote under a foreign domain while retaining the actual account PDAs.
  const update = active.tx.instructions[1];
  const data = Buffer.from(update.data);
  const message = data.subarray(8, -64);
  PublicKey.default.toBuffer().copy(message, 1);
  const foreign = Ed25519Program.createInstructionWithPrivateKey({ privateKey: quoteAuthority.secretKey, message });
  await reject(new Transaction().add(foreign, { ...update, data }), /InvalidQuoteSignature/);
  await reject((await prepare({ issued: blockTime - 180 })).tx, /QuoteExpired/);
  await program.provider.sendAndConfirm(active.tx, [], { commitment: 'confirmed' });
  await reject(new Transaction().add(...active.tx.instructions), /already in use|AccountDiscriminatorAlreadySet/);
  return { receipt: active.receipt, alias: [...alias], encryption: [...encryption], prepare };
}
