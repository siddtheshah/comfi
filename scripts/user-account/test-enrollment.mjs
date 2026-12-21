import assert from 'node:assert/strict';
import BN from 'bn.js';
import { Keypair, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';

export async function testEnrollment({ program, administrator, creator, global, pool, member, vault, mint, roll, deposit, pda, number }) {
  const { connection } = program.provider;
  const payer = administrator.publicKey;
  const budget = pda(Buffer.from('enrollment'), pool.toBuffer());
  const owner = { creator: creator.publicKey, pool, budget };
  const fund = (slots, cap) => program.methods.fundEnrollment(payer, slots, new BN(cap), new BN(10_000)).accounts(owner).rpc();
  const cancel = () => program.methods.cancelEnrollment().accounts(owner).rpc();
  const balance = address => connection.getBalance(address, 'confirmed');
  const slots = async () => (await program.account.enrollmentBudget.fetch(budget)).slots;
  const send = (ix, ...signers) => sendAndConfirmTransaction(connection, new Transaction().add(ix),
    [administrator, ...signers], { commitment: 'confirmed', preflightCommitment: 'confirmed' });
  const candidates = [Keypair.generate(), Keypair.generate()];
  const proposals = candidates.map((_, i) => pda(Buffer.from('proposal'), pool.toBuffer(), number(i)));
  const memberFor = key => pda(Buffer.from('member'), pool.toBuffer(), key.toBuffer());
  const ata = key => getAssociatedTokenAddressSync(mint, key);
  const [first, second] = candidates;
  const source = await getOrCreateAssociatedTokenAccount(connection, administrator, mint, first.publicKey);
  await mintTo(connection, administrator, mint, source.address, administrator, 1_000_000n);
  for (const [i, candidate] of candidates.entries()) {
    await program.methods.createProposal({ admitMember: { candidateWallet: candidate.publicKey, vouchedBy: creator.publicKey } })
      .accounts({ proposerWallet: creator.publicKey, pool, proposer: member, proposal: proposals[i] }).rpc();
  }
  await assert.rejects(fund(3, 10_000_000), /InvalidEnrollmentBudget/);
  await fund(1, 10_001);
  const unauthorizedCancel = await program.methods.cancelEnrollment().accounts({ ...owner, creator: payer }).instruction();
  await assert.rejects(send(unauthorizedCancel), /ConstraintHasOne/);
  const instruction = (candidate, proposal, amount = 0) => program.methods.sponsoredJoinPool({
    initialDeposit: new BN(amount), aliasHash: Array(32).fill(0), encryptionPublicKey: Array(32).fill(0),
  }).accounts({ user: candidate.publicKey, global, pool, userUsdc: ata(candidate.publicKey), vault,
    member: memberFor(candidate.publicKey), payer, budget, mint, proposal, inviter: proposal ? member : null }).instruction();
  const join = await instruction(first, proposals[0], 1_000_000);
  const free = await instruction(second, proposals[1]);
  await assert.rejects(send(await instruction(first, null), first), /AdmissionGated/);
  await assert.rejects(send(join, first), /ProposalNotExecutable/);
  await roll({ pool, member });
  for (const proposal of proposals) {
    const receipt = pda(Buffer.from('vote'), proposal.toBuffer(), member.toBuffer());
    await program.methods.vote(true).accounts({ voterWallet: creator.publicKey, pool, proposal, voter: member, receipt }).rpc();
    await program.methods.finalizeProposal().accounts({ pool, proposal }).rpc();
  }
  await deposit({ pool, member, vault }, 10_000_000);
  await roll({ pool, member });
  const wrongPayer = await instruction(first, proposals[0]);
  wrongPayer.keys[6].pubkey = creator.publicKey;
  await assert.rejects(send(wrongPayer, first, creator), /Unauthorized/);
  const unsigned = await instruction(first, proposals[0]);
  unsigned.keys[0].isSigner = false;
  await assert.rejects(send(unsigned), /AccountNotSigner/);
  await assert.rejects(send(await instruction(second, proposals[0]), second), /InvalidCandidate/);
  await assert.rejects(send(join, first), /EnrollmentCostExceeded/);
  assert.equal(await slots(), 1);
  assert.equal(await connection.getAccountInfo(memberFor(first.publicKey)), null);
  await cancel();
  await fund(1, 10_000_000);
  const before = await balance(budget);
  const vaultBefore = BigInt((await connection.getTokenAccountBalance(vault)).value.amount);
  assert.equal(await balance(first.publicKey), 0);
  await send(join, first);
  assert.equal(await balance(first.publicKey), 0);
  assert.equal(before - await balance(budget), await balance(memberFor(first.publicKey)) + 10_000);
  assert.equal(BigInt((await connection.getTokenAccountBalance(vault)).value.amount), vaultBefore + 1_000_000n);
  const record = await program.account.member.fetch(memberFor(first.publicKey));
  assert(record.wallet.equals(first.publicKey) && record.vouchedBy.equals(creator.publicKey));
  assert.equal(record.totalContributions.toNumber(), 1_000_000);
  assert.equal(await slots(), 0);
  await assert.rejects(send(await instruction(first, proposals[0]), first), /AccountNotSystemOwned/);
  await assert.rejects(send(free, second), /EnrollmentExhausted/);
  assert.equal(await connection.getAccountInfo(ata(second.publicKey)), null);
  await cancel();
  await fund(1, 9_000_000);
  const remaining = await balance(budget);
  await send(free, second);
  assert.equal(await balance(second.publicKey), 0);
  assert.equal(remaining - await balance(budget),
    await balance(memberFor(second.publicKey)) + await balance(ata(second.publicKey)) + 10_000);
  assert.equal((await program.account.member.fetch(member)).vouchedCount, 2);
  assert.equal(await connection.getAccountInfo(memberFor(payer)), null);
  await cancel();
  assert.equal(await connection.getAccountInfo(budget), null);
}
