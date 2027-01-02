// Real SPL vaults on an ephemeral testing validator. See adr11-localnet.sh.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import anchor from '@coral-xyz/anchor'
import BN from 'bn.js'
import { ComputeBudgetProgram, Connection, PublicKey, Keypair, Transaction } from '@solana/web3.js'
import { createAccount, getAssociatedTokenAddressSync, createAssociatedTokenAccount, mintTo, freezeAccount, thawAccount } from '@solana/spl-token'
import { requireLocalnet } from './user-account/client.mjs'
import { saveGenesis } from './release-genesis.mjs'
import { runRollover, indexNewProposals } from '../apps/shared/rollover-inventory.ts'
import { reconcileClosureJournal } from '../apps/shared/closure-claims.ts'
import { rolloverOperator } from '../apps/shared/rollover-operator.ts'
import { readState, meta } from '../apps/shared/rollover-state.ts'
import { scanBatch } from '../apps/shared/rollover-scan.ts'

const modes = ['shortfall', 'exact', 'conflict', 'surplus', 'defer', 'unavailable', 'pages', 'terminal']
const mode = process.argv[3]
assert(process.argv.length <= 4 && (mode === undefined || modes.includes(mode) || mode === 'vtc'), 'Unknown funding case')
assert(['0', '1'].includes(process.env.COMFI_RELEASE_STAGE), 'Run via adr11-localnet.sh funding')
const rpc = new Connection(requireLocalnet(process.argv[2]), 'confirmed')
const dir = process.env.COMFI_LOCALNET_STATE_DIR
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const payer = Keypair.fromSecretKey(Uint8Array.from(await json(join(dir, 'administrator.json'))))
const program = new anchor.Program(await json('target/idl/comfi.json'), new anchor.AnchorProvider(rpc,
  new anchor.Wallet(payer), { commitment: 'confirmed', preflightCommitment: 'confirmed' }))
const pda = (seed, ...args) => PublicKey.findProgramAddressSync([Buffer.from(seed), ...args.map(k =>
  k instanceof PublicKey ? k.toBuffer() : new BN(k).toArrayLike(Buffer, 'le', 8))], program.programId)[0]
const global = pda('global')
const { usdcMint: mint, treasuryUsdc } = await program.account.globalConfig.fetch(global)
const balance = async account => BigInt((await rpc.getTokenAccountBalance(account)).value.amount)
const units = n => new BN(n * 1e6)
const zeros = Array(32).fill(0)
const wallet = payer.publicKey
const source = process.env.COMFI_RELEASE_STAGE === '0' ? await createAccount(rpc, payer, mint, wallet, Keypair.generate()) : null
const variant = obj => Object.keys(obj)[0]
const terminalFile = join(dir, 'terminal.json')

async function scenario(name) {
  console.log('Creating', name)
  const voting = name === 'vtc'
  const cash = { shortfall: 100, exact: 110, conflict: 111, terminal: 100 }[name] ?? 112
  const obligation = units(cash / 4)
  const { nextPoolId } = await program.account.globalConfig.fetch(global)
  const pool = pda('pool', nextPoolId)
  const member = pda('member', pool, wallet)
  const vault = getAssociatedTokenAddressSync(mint, pool, true)
  const destination = await createAssociatedTokenAccount(rpc, payer, mint, Keypair.generate().publicKey)
  const state = () => program.account.pool.fetch(pool)
  const guard = () => program.account.control.fetch(pda('control', pool))
  const operator = rolloverOperator(program, pool, payer)
  const roll = async () => {
    const before = await state()
    const result = await runRollover(program, pool, before, payer, { testing: true })
    assert(result.published, result.errors.join('\n'))
    assert((await state()).currentCycle.eq(before.currentCycle.addn(1)))
  }
  const deposit = () => program.methods.deposit(obligation).accounts({
    global, pool, member, vault, memberWallet: wallet, sourceUsdc: source,
  }).rpc()
  await program.methods.createPool({
    memberCap: voting ? 1 : 3, minimumDeposit: units(1), memberObligationAmount: obligation, initialDeposit: obligation,
    enrollmentFee: units(1), voteThreshold: 5001, votingPeriodSeconds: new BN(60), timelockSeconds: new BN(0),
    cycleDurationSeconds: new BN(voting ? 8 : 86400), creatorAliasHash: zeros, creatorEncryptionPublicKey: zeros,
    closureTiming: { cycles: new BN(voting ? 3 : 1), notice: new BN(0) }, testingEnabled: true,
    spenderLimitDeadlineCycles: new BN(voting ? 4 : 1), withdrawalDeadlineCycles: new BN(1), configModificationDeadlineCycles: new BN(1),
    spenderLimitExecutionMode: { onDeadline: {} }, withdrawalExecutionMode: { onDeadline: {} },
    configModificationExecutionMode: { onDeadline: {} },
  }).accounts({ global, pool, vault, usdcMint: mint, creator: wallet, creatorMember: member,
    creatorUsdc: source, treasuryUsdc }).rpc()
  return async () => {
    const proposer = proposal => ({ pool, proposer: member, proposerWallet: wallet, proposal })
    if (voting) {
      const proposals = [0, 1, 2].map(id => pda('proposal', pool, id))
      const [opposed, silent, revised] = proposals
      for (const [i, proposal] of proposals.entries()) {
        await program.methods.createProposal({ setSpenderLimit: { member, cap: units(i + 1) } })
          .accounts(proposer(proposal)).remainingAccounts([meta(member)]).rpc()
      }
      const vote = (proposal, approve) => program.methods.vote(approve).accounts({
        pool, proposal, voter: member, voterWallet: wallet, receipt: pda('vote', proposal, member),
      }).rpc()
      for (let i = 0; i <= 4; i++) {
        if (i === 1) {
          await vote(opposed, false)
          await vote(revised, false)
        }
        if (i === 2) await vote(revised, true)
        if (i === 3) await assert.rejects(vote(opposed, true), /ProposalNotOpen/)
        await deposit()
        await roll()
        const [no, abstain, recover] = await program.account.proposal.fetchMultiple(proposals)
        const totals = p => [p.terms.tally.completed, p.terms.tally.available.toNumber(), p.yesVotes, p.noVotes]
        // At halfway even two future YES cannot fix 0/2 approval or 0/2 turnout.
        const settled = Math.min(i, 2)
        assert.deepEqual(totals(no), [settled, settled, 0, settled])
        assert.deepEqual(totals(abstain), [settled, settled, 0, 0])
        for (const p of [no, abstain]) assert.equal(variant(p.state) === 'rejected', i >= 2)
        assert.deepEqual(totals(recover), [i, i, Math.max(0, i - 1), Number(i > 0)])
        if (i > 0) assert.equal(variant(recover.state), i === 4 ? 'executable' : 'open')
      }
      await operator.ballotAction('open')
      await operator.ballotAction('reject')
      await assert.rejects(operator.ballotAction('reject'), /Closure choice already recorded/)
      await operator.ballotAction('approve')
      const ballot = pda('ballot', pool, 1), control = pda('control', pool)
      const receipt = pda('vote', pool, 1, wallet)
      await assert.rejects(program.methods.reviseClosure(false, new BN(1))
        .accounts({ signer: wallet, voter: member, pool, control, ballot, receipt }).rpc(), /DuplicateClosureVote/)
      const deadline = (await program.account.closureBallot.fetch(ballot)).deadline.toNumber()
      while (await rpc.getBlockTime(await rpc.getSlot()) < deadline + 1) await new Promise(resolve => setTimeout(resolve, 500))
      const other = Keypair.generate()
      await program.methods.finalizeClosureBallot().accounts({ pool, control, ballot, signer: other.publicKey }).signers([other]).rpc()
      const result = await program.account.closureBallot.fetch(ballot)
      assert(result.result.won && result.denominator.eqn(3) && result.yes.eqn(3) && result.no.isZero())
      console.log('Early rejection on approval and turnout, revised 3 YES / 1 NO passed at deadline, closure 3 YES, stale revision rejected, permissionless finalization')
      return
    }
    if (name === 'pages') {
      for (let base = 0; base < 64; base += 8) {
        const tx = new Transaction()
        for (let i = base; i < base + 8; i++) {
          tx.add(await program.methods.createProposal({ setSpenderLimit: { member, cap: units(1) } })
            .accounts(proposer(pda('proposal', pool, i))).remainingAccounts([meta(member)]).instruction())
        }
        await program.provider.sendAndConfirm(tx)
      }
    }
    await deposit()
    await roll()
    const requests = [0, 1].map(i => pda('request', pool, i))
    const amounts = name === 'exact' ? [50, 60] : [60, 50]
    for (const [i, request] of requests.entries()) {
      await program.methods.requestWithdrawal({
        recipient: i && name === 'conflict' ? global : destination,
        amount: units(amounts[i]), justificationHash: zeros, requiresProposal: true,
      }).accounts({ pool, request, member, memberWallet: wallet }).rpc()
    }
    const approvals = []
    for (const request of [...requests, requests[0]]) {
      const proposal = pda('proposal', pool, (await state()).nextProposalId)
      const action = { approveWithdrawal: { request } }
      const builder = name === 'defer' ? program.methods.createProposalWithTerms(action, {
        blocking: false, deferCycles: 1, reproposeAfter: null,
      }) : program.methods.createProposal(action)
      await builder.accounts(proposer(proposal)).remainingAccounts([meta(request)]).rpc()
      approvals.push(proposal)
    }
    await deposit()
    await roll()
    const vote = (proposal, approve = true) => program.methods.vote(approve).accounts({
      pool, proposal, voter: member, voterWallet: wallet, receipt: pda('vote', proposal, member),
    }).rpc()
    for (const proposal of approvals) await vote(proposal)
    const delayed = pda('proposal', pool, 3)
    if (name === 'terminal') {
      const request = pda('request', pool, 2)
      await program.methods.requestWithdrawal({
        recipient: destination, amount: units(1), justificationHash: zeros, requiresProposal: true,
      }).accounts({ pool, request, member, memberWallet: wallet }).rpc()
      await program.methods.createProposal({ approveWithdrawal: { request } })
        .accounts(proposer(delayed)).remainingAccounts([meta(request)]).rpc()
    }
    await deposit()
    await roll()
    // Terminal case leaves no funded member for N+1. Its synthetic genesis
    // enables one-cycle automatic closure alongside the winning ballot.
    if (name !== 'terminal') await deposit()
    const before = await state()
    const start = await balance(vault)
    const frozen = ['defer', 'unavailable'].includes(name)
    if (frozen) await freezeAccount(rpc, payer, destination, mint, payer)
    if (name === 'terminal') {
      await vote(delayed)
      await operator.ballotAction('open')
      await operator.ballotAction('approve')
      const ballot = pda('ballot', pool, 1)
      const w = new BN(await rpc.getBlockTime(await rpc.getSlot()))
      await saveGenesis(program, [wallet, treasuryUsdc, mint, vault, destination], [
        [pool, 'pool', p => { p.ballot.winningDeadline = p.closureTally.deadline = w; p.closureTally.start = w.subn(86400); p.cycleStartedAt = w.sub(p.cycleDurationSeconds); p.autoCloseCyclesThreshold = new BN(1) }],
        [ballot, 'closureBallot', b => { b.deadline = w; b.openedAt = w.subn(86400) }],
      ])
      await writeFile(terminalFile, JSON.stringify({ pool, vault, member, approvals, delayed }))
      return
    }
    await indexNewProposals(program, pool, before.nextProposalId, payer)
    if (name === 'pages') {
      const inventory = await program.account.rolloverInventory.fetch(pda('rollover-inventory', pool, 0))
      assert.deepEqual(inventory.ids.slice(0, 3).map(n => n.toNumber()), [64, 65, 66])
    }
    const snapshot = await readState(program, pool)
    const batch = await scanBatch(snapshot, wallet)
    if (name === 'exact') {
      const peer = Keypair.generate()
      await rpc.confirmTransaction(await rpc.requestAirdrop(peer.publicKey, 1_000_000_000), 'confirmed')
      const latest = await rpc.getLatestBlockhash('confirmed')
      const race = await Promise.all([payer, peer].map(async signer => {
        const tx = await (await scanBatch(snapshot, signer.publicKey)).transaction()
        tx.feePayer = signer.publicKey
        tx.recentBlockhash = latest.blockhash
        tx.sign(signer)
        const signature = await rpc.sendRawTransaction(tx.serialize(), { skipPreflight: true })
        return (await rpc.confirmTransaction({ ...latest, signature }, 'confirmed')).value.err
      }))
      const code = program.rawIdl.errors.find(e => e.name === 'InvalidRolloverProgress').code
      assert.equal(race.filter(err => err === null).length, 1)
      assert.deepEqual(race.find(Boolean), { InstructionError: [0, { Custom: code }] })
    } else await batch.rpc()
    await assert.rejects(batch.preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 300000 })]).rpc(), /InvalidRolloverProgress/)
    assert((await state()).withdrawalReserve.isZero())
    await roll()
    const b = await program.account.budget.fetch(pda('budget', pool, 4))
    const expected = { shortfall: 'shortfall', conflict: 'conflict', unavailable: 'unavailable', defer: 'deferred' }[name] ?? 'accepted'
    assert.equal(variant(b.decision), expected)
    assert.equal(b.requested.toString(), '110000000')
    assert(b.distinct.eqn(2))
    assert((await program.account.proposal.fetch(approvals[2])).state.superseded)
    assert.equal(await balance(vault), start)
    const accepted = expected === 'accepted'
    assert((await guard()).outstanding.eq(units(accepted ? 110 : 0)))
    assert((await state()).withdrawalReserve.eq(b.reserved))
    if (name === 'defer') await thawAccount(rpc, payer, destination, mint, payer)
    if (!accepted) {
      await assert.rejects(operator.settle(new BN(0)), /No accepted unpaid/)
      assert((await state()).cumulativeBenefitPerMember.eq(before.cumulativeBenefitPerMember))
      if (name === 'defer') {
        await assert.rejects(operator.successor(approvals[0]), /Successor is not due/)
        await deposit()
        await roll()
        assert((await guard()).outstanding.eq(units(110)))
      } else {
        let failed = approvals.slice(0, 2)
        const rounds = name === 'unavailable' ? 3 : 1
        for (let round = 1; round <= rounds; round++) {
          const successors = []
          for (const approval of failed) {
            const old = await program.account.proposal.fetch(approval)
            const outcome = await program.account.withdrawalOutcome.fetch(pda('withdrawal-outcome', approval))
            assert.equal(variant(outcome.reason), name === 'shortfall' ? 'shortfall' : 'budgetRejected')
            assert(old.state.fundingFailed && old.terms.runtime.successorDue.eq(outcome.endingCycle.addn(1)))
            const fresh = pda('proposal', pool, (await state()).nextProposalId)
            await operator.successor(approval)
            await assert.rejects(operator.successor(approval), /Successor is not due/)
            const next = await program.account.proposal.fetch(fresh)
            assert(next.terms.runtime.predecessor.eq(old.id))
            assert.equal(next.yesVotes + next.noVotes, 0)
            successors.push({ fresh, cycle: next.votingCycle })
          }
          if (name === 'conflict') break
          const approve = name === 'shortfall' || round < rounds
          // Vote only in a full window. A late materialization queues for N+1.
          const last = BN.max(successors[0].cycle, successors[1].cycle).addn(approve ? 1 : 0)
          assert(last.lte((await state()).currentCycle.addn(2)))
          while ((await state()).currentCycle.lte(last)) {
            const { currentCycle } = await state()
            for (const { fresh, cycle } of successors) if (cycle.eq(currentCycle)) await vote(fresh, approve)
            await deposit()
            await roll()
          }
          failed = successors.map(item => item.fresh)
          if (!approve) {
            for (const fresh of failed) {
              assert((await program.account.proposal.fetch(fresh)).state.rejected)
              await assert.rejects(operator.successor(fresh), /Successor is not due/)
            }
          }
          assert((await guard()).outstanding.eq(units(name === 'shortfall' ? 110 : 0)))
        }
      }
    }
    if (!(await guard()).outstanding.isZero()) {
      const results = await operator.payments()
      assert.equal(results.length, 2)
      for (const entry of results) assert(!entry.error, entry.error)
      assert.equal(await balance(destination), 110_000_000n)
      assert((await guard()).outstanding.isZero() && (await state()).withdrawalReserve.isZero())
    } else assert.equal(await balance(destination), 0n)
    console.log(name, cash, expected, 'recipient', String(await balance(destination)))
  }
}

if (process.env.COMFI_RELEASE_STAGE === '1') {
  const fixture = await json(terminalFile)
  const pool = new PublicKey(fixture.pool), vault = new PublicKey(fixture.vault), member = new PublicKey(fixture.member)
  const start = await balance(vault)
  const before = await program.account.pool.fetch(pool)
  const phases = new Set()
  for (let i = 0; i < 64; i++) {
    const s = await readState(program, pool)
    phases.add(variant(s.expected.phase))
    if (s.current.currentCycle.gt(before.currentCycle)) break
    await runRollover(program, pool, before, payer, { maxBatches: 1 })
  }
  for (const phase of ['budget', 'terminal', 'outcomes', 'closure', 'completion', 'completed']) {
    assert(phases.has(phase), 'Missing phase ' + phase + ' in ' + [...phases])
  }
  for (const key of [...fixture.approvals.slice(0, 2), fixture.delayed]) {
    const outcome = await program.account.withdrawalOutcome.fetch(pda('withdrawal-outcome', new PublicKey(key)))
    assert.equal(variant(outcome.reason), key === fixture.delayed ? 'poolClosed' : 'shortfall')
    assert.equal(outcome.successor, null)
  }
  const after = await program.account.pool.fetch(pool)
  assert(after.isClosing && after.nextProposalId.eq(before.nextProposalId))
  await assert.rejects(rolloverOperator(program, pool, payer).successor(new PublicKey(fixture.approvals[0])), /Successor is not due/)
  await reconcileClosureJournal(rpc, program.programId, pool, vault, tx => program.provider.sendAndConfirm(tx))
  await program.methods.claimClosureRefund().accounts({
    pool, global, vault, member, memberWallet: wallet, memberUsdc: treasuryUsdc,
  }).rpc()
  assert.equal(start, 100_000_000n)
  assert.equal(await balance(vault), 0n)
  console.log('terminal shortfall, no successors, refunded', String(start))
} else {
  await mintTo(rpc, payer, mint, source, payer, 2_000_000_000n)
  const selected = mode ? [mode] : modes
  for (let offset = 0; offset < selected.length; offset += 4) {
    const cases = []
    for (const name of selected.slice(offset, offset + 4)) cases.push(await scenario(name))
    await Promise.all(cases.map(run => run()))
  }
}
