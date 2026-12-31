import assert from 'node:assert/strict';
import BN from 'bn.js';
import { Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from '@solana/spl-token';

export async function testEnrollment({ program, administrator, creator, global, pool, member, vault, mint, roll, deposit, createPool, pda, number }) {
  const { connection } = program.provider;
  const budget = pda(Buffer.from('enrollment'), pool.toBuffer());
  const ata = owner => getAssociatedTokenAddressSync(mint, owner, true);
  const creatorUsdc = ata(creator.publicKey);
  const budgetVault = ata(budget);
  const tokenBalance = async account => BigInt((await connection.getTokenAccountBalance(account, 'confirmed')).value.amount);
  const solBalance = address => connection.getBalance(address, 'confirmed');
  const slots = async () => (await program.account.enrollmentBudget.fetch(budget)).slots;

  const fund = (slotCount, rewardUsdc) => program.methods
    .fundEnrollment(slotCount, new BN(rewardUsdc))
    .accounts({ creator: creator.publicKey, global, pool, creatorUsdc, budget, budgetVault, mint })
    .rpc();
  const cancel = () => program.methods
    .cancelEnrollment()
    .accounts({ creator: creator.publicKey, global, pool, creatorUsdc, budget, budgetVault })
    .rpc();
  const sendAs = (payer, ix, ...extraSigners) => sendAndConfirmTransaction(
    connection,
    new Transaction().add(ix),
    [payer, ...extraSigners],
    { commitment: 'confirmed', preflightCommitment: 'confirmed' },
  );
  const fundSol = async (recipient, lamports) => {
    const tx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: administrator.publicKey,
      toPubkey: recipient,
      lamports,
    }));
    await sendAndConfirmTransaction(connection, tx, [administrator], { commitment: 'confirmed' });
  };

  const candidates = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const [first, second, unfundedSol] = candidates;
  const proposals = [first, second].map((_, i) => pda(Buffer.from('proposal'), pool.toBuffer(), number(i)));
  const memberFor = (targetPool, key) => pda(Buffer.from('member'), targetPool.toBuffer(), key.toBuffer());
  const associationFor = key => pda(Buffer.from('sponsored_enrollment'), key.toBuffer());

  // Fund `first` with SOL (member fronts gas & rent) and USDC for initial deposit.
  // Fund `second` with SOL only (no existing USDC ATA, joins with 0 deposit and gets USDC reward).
  // Leave `unfundedSol` with 0 SOL to prove zero-SOL join is rejected.
  await fundSol(first.publicKey, 50_000_000);
  await fundSol(second.publicKey, 50_000_000);
  const firstSource = await getOrCreateAssociatedTokenAccount(connection, administrator, mint, first.publicKey);
  await mintTo(connection, administrator, mint, firstSource.address, administrator, 1_000_000n);

  for (const [i, candidate] of [first, second].entries()) {
    await program.methods
      .createProposal({ admitMember: { candidateWallet: candidate.publicKey, vouchedBy: creator.publicKey } })
      .accounts({ proposerWallet: creator.publicKey, pool, proposer: member, proposal: proposals[i] })
      .remainingAccounts([{ pubkey: memberFor(pool, candidate.publicKey), isSigner: false, isWritable: false }])
      .rpc();
  }

  // Invalid budget checks: slots > remaining capacity (2) or zero reward rejected.
  await assert.rejects(fund(3, 500_000), /InvalidEnrollmentBudget/);
  await assert.rejects(fund(1, 0), /InvalidEnrollmentBudget/);

  const rewardUsdc = 250_000;
  const creatorUsdcBeforeFund = await tokenBalance(creatorUsdc);
  const poolSolBeforeFund = await solBalance(pool);
  await fund(1, rewardUsdc);
  assert.equal(await tokenBalance(budgetVault), BigInt(rewardUsdc));
  assert.equal(creatorUsdcBeforeFund - await tokenBalance(creatorUsdc), BigInt(rewardUsdc));
  assert.equal(await solBalance(pool), poolSolBeforeFund, 'Pool account must not hold enrollment SOL');

  // Unauthorized cancel rejected.
  const adminUsdc = await getOrCreateAssociatedTokenAccount(connection, administrator, mint, administrator.publicKey);
  const unauthorizedCancel = await program.methods
    .cancelEnrollment()
    .accounts({ creator: administrator.publicKey, global, pool, creatorUsdc: adminUsdc.address, budget, budgetVault })
    .instruction();
  await assert.rejects(sendAs(administrator, unauthorizedCancel), /ConstraintHasOne/);

  const joinIx = (targetPool, targetVault, targetBudget, targetBudgetVault, candidate, proposal, inviterMember, amount = 0) =>
    program.methods.sponsoredJoinPool({
      initialDeposit: new BN(amount),
      aliasHash: Array(32).fill(0),
      encryptionPublicKey: Array(32).fill(0),
    }).accounts({
      user: candidate.publicKey,
      global,
      pool: targetPool,
      userUsdc: ata(candidate.publicKey),
      vault: targetVault,
      member: memberFor(targetPool, candidate.publicKey),
      sponsoredEnrollment: associationFor(candidate.publicKey),
      budget: targetBudget,
      budgetVault: targetBudgetVault,
      mint,
      proposal,
      inviter: inviterMember,
    }).instruction();

  const firstJoin = await joinIx(pool, vault, budget, budgetVault, first, proposals[0], member, 1_000_000);
  const secondJoin = await joinIx(pool, vault, budget, budgetVault, second, proposals[1], member, 0);

  // Admission rules & executable proposal checks preserved.
  await assert.rejects(
    sendAs(first, await joinIx(pool, vault, budget, budgetVault, first, null, null, 1_000_000)),
    /AdmissionGated/,
  );
  await assert.rejects(sendAs(first, firstJoin), /ProposalNotExecutable/);

  await roll({ pool, member });
  for (const proposal of proposals) {
    const receipt = pda(Buffer.from('vote'), proposal.toBuffer(), member.toBuffer());
    await program.methods.vote(true).accounts({ voterWallet: creator.publicKey, pool, proposal, voter: member, receipt }).rpc();
    await program.methods.finalizeProposal().accounts({ pool, proposal }).rpc();
  }
  await deposit({ pool, member, vault }, 10_000_000);
  await roll({ pool, member });

  // Missing member signature rejected.
  const unsigned = await joinIx(pool, vault, budget, budgetVault, first, proposals[0], member, 1_000_000);
  unsigned.keys[0].isSigner = false;
  await assert.rejects(sendAs(administrator, unsigned), /AccountNotSigner/);

  // Wrong candidate for invitation rejected.
  await assert.rejects(
    sendAs(second, await joinIx(pool, vault, budget, budgetVault, second, proposals[0], member, 0)),
    /InvalidCandidate/,
  );

  // Zero-SOL candidate cannot front gas/rent for account setup.
  assert.equal(await solBalance(unfundedSol.publicKey), 0);
  await assert.rejects(
    sendAs(unfundedSol, await joinIx(pool, vault, budget, budgetVault, unfundedSol, proposals[0], member, 0)),
    /insufficient|Attempt to debit|no record of a prior credit/i,
  );

  // Funded member `first` fronts SOL, deposits 1 USDC into pool vault, associates one-time PDA, and receives 0.25 USDC reward.
  const firstSolBefore = await solBalance(first.publicKey);
  const vaultBefore = await tokenBalance(vault);
  await sendAs(first, firstJoin);
  assert.ok(await solBalance(first.publicKey) < firstSolBefore, 'Joining member must front SOL gas and account rent');
  assert.equal(await solBalance(pool), poolSolBeforeFund, 'Pool SOL balance must remain untouched on join');
  assert.equal(await tokenBalance(vault), vaultBefore + 1_000_000n);
  assert.equal(await tokenBalance(firstSource.address), BigInt(rewardUsdc));
  assert.equal(await tokenBalance(budgetVault), 0n);
  assert.equal(await slots(), 0);

  const memberRecord = await program.account.member.fetch(memberFor(pool, first.publicKey));
  assert(memberRecord.wallet.equals(first.publicKey) && memberRecord.vouchedBy.equals(creator.publicKey));
  assert.equal(memberRecord.totalContributions.toNumber(), 1_000_000);

  const association = await program.account.sponsoredEnrollment.fetch(associationFor(first.publicKey));
  assert(association.user.equals(first.publicKey));
  assert(association.sponsoringPool.equals(pool));
  assert(association.member.equals(memberFor(pool, first.publicKey)));
  assert.equal(association.rewardUsdc.toNumber(), rewardUsdc);

  // Duplicate join on the same pool is rejected.
  await assert.rejects(
    sendAs(first, await joinIx(pool, vault, budget, budgetVault, first, proposals[0], member, 0)),
    /already in use|AccountNotSystemOwned/,
  );

  // Exhausted slots rejected without creating `second`'s ATA or member account.
  await assert.rejects(sendAs(second, secondJoin), /EnrollmentExhausted/);
  assert.equal(await connection.getAccountInfo(ata(second.publicKey)), null);
  assert.equal(await connection.getAccountInfo(memberFor(pool, second.publicKey)), null);

  // Cancel empty budget and re-fund 1 slot for `second` (who has no ATA yet and deposits 0).
  await cancel();
  assert.equal(await connection.getAccountInfo(budget), null);
  assert.equal(await connection.getAccountInfo(budgetVault), null);

  await fund(1, rewardUsdc);
  const secondSolBefore = await solBalance(second.publicKey);
  await sendAs(second, secondJoin);
  assert.ok(await solBalance(second.publicKey) < secondSolBefore, 'Joining member must front SOL for ATA, Member, and SponsoredEnrollment');
  assert.equal(await tokenBalance(ata(second.publicKey)), BigInt(rewardUsdc));
  assert.equal((await program.account.member.fetch(member)).vouchedCount, 2);
  await cancel();

  // Cross-pool one-time check: `first` already associated with `pool` cannot claim a second USDC reward on another pool!
  const secondPool = await createPool(20_000_000, 20);
  const secondBudget = pda(Buffer.from('enrollment'), secondPool.pool.toBuffer());
  const secondBudgetVault = ata(secondBudget);
  const secondPoolProposal = pda(Buffer.from('proposal'), secondPool.pool.toBuffer(), number(0));
  await program.methods
    .createProposal({ admitMember: { candidateWallet: first.publicKey, vouchedBy: creator.publicKey } })
    .accounts({ proposerWallet: creator.publicKey, pool: secondPool.pool, proposer: secondPool.member, proposal: secondPoolProposal })
    .remainingAccounts([{ pubkey: memberFor(secondPool.pool, first.publicKey), isSigner: false, isWritable: false }])
    .rpc();
  await roll(secondPool);
  const receipt2 = pda(Buffer.from('vote'), secondPoolProposal.toBuffer(), secondPool.member.toBuffer());
  await program.methods.vote(true).accounts({ voterWallet: creator.publicKey, pool: secondPool.pool, proposal: secondPoolProposal, voter: secondPool.member, receipt: receipt2 }).rpc();
  await program.methods.finalizeProposal().accounts({ pool: secondPool.pool, proposal: secondPoolProposal }).rpc();
  await deposit(secondPool, 10_000_000);
  await roll(secondPool);

  const creatorBeforePool2 = await tokenBalance(creatorUsdc);
  await program.methods
    .fundEnrollment(1, new BN(rewardUsdc))
    .accounts({ creator: creator.publicKey, global, pool: secondPool.pool, creatorUsdc, budget: secondBudget, budgetVault: secondBudgetVault, mint })
    .rpc();
  await assert.rejects(
    sendAs(first, await joinIx(secondPool.pool, secondPool.vault, secondBudget, secondBudgetVault, first, secondPoolProposal, secondPool.member, 0)),
    /already in use/,
  );
  // Cancel sweeps unused USDC cleanly back to creator and closes both accounts.
  await program.methods
    .cancelEnrollment()
    .accounts({ creator: creator.publicKey, global, pool: secondPool.pool, creatorUsdc, budget: secondBudget, budgetVault: secondBudgetVault })
    .rpc();
  assert.equal(await tokenBalance(creatorUsdc), creatorBeforePool2);
  assert.equal(await connection.getAccountInfo(secondBudget), null);
  assert.equal(await connection.getAccountInfo(secondBudgetVault), null);
}
