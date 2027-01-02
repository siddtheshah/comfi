import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import { createHash } from 'node:crypto'
import { prepareClosureClaims } from '../../shared/closure-claims.ts'
import { automationSpenderId, buildGovernanceTransaction, decodeProposal, decodeSpenderCycle, decodeVotingMember, decodeWithdrawal, deriveCycleElectoratePda, encodeAction, fetchGovernance, fetchTreasury, parseUsdc, proposalEligibility, proposalKinds, requiredVotes, votingPower, type GovernanceSnapshot, type ProposalAction } from '../src/governance.ts'
import { poolFromAccount, toBase58 } from '../src/solana.ts'
import { creator, poolAddress, poolBytes } from './fixtures/pool.ts'
import { memberAddress, programId, proposalAddress, proposalBytes, memberBytes, spenderCycleBytes, withdrawalBytes } from './fixtures/governance.ts'

function snapshot(): GovernanceSnapshot {
  const pool = poolFromAccount(poolAddress,poolBytes({ locked:false }).toString('base64'),'100000000')
  pool.metrics.withdrawalReserve = 0n
  pool.voteThreshold=5001;pool.metrics!.fundedMemberCount=3;pool.metrics!.votingMemberCount=3
  return { pool, now:1_790_000_000n, members:[decodeVotingMember(memberAddress,memberBytes(), 9n)],proposals:[decodeProposal(proposalAddress,proposalBytes(5))], withdrawals:[], receipts:[] }
}
test('closure preparation rejects an incomplete member chain before sending a transaction', async () => {
  const owner = new PublicKey(programId)
  const pool = new PublicKey(poolAddress)
  const vault = new PublicKey(snapshot().pool.vault)
  const data = Buffer.alloc(825)
  const connection = {
    getAccountInfo: async () => ({ owner, data, executable: false, lamports: 1, rentEpoch: 0 }),
  }
  await assert.rejects(
    () => prepareClosureClaims(connection, owner, pool, vault, memberAddress, new Map(), async () => {
      assert.fail('Sending a tally requires the linked member')
    }),
    /pool member list is incomplete/,
  )
})

for (const [tag, kind] of proposalKinds.entries()) test(`decodes ${kind} in independent Rust field order`, () => {
  const p=decodeProposal(proposalAddress,proposalBytes(tag))
  assert.equal(p.origin, 'member')
  assert.equal(p.action.kind,kind);assert.equal(p.yesVotes,2);assert.equal(p.votingCycle,9n);assert.equal(p.deadlineCycle,10n);assert.equal(p.executableCycle,11n);assert.equal(p.executionMode,'on_deadline');assert.equal(p.voteThreshold,5001)
  if(p.action.kind==='SetSpenderLimit')assert.equal(p.action.cap,9_007_199_254_740_993n)
  if (p.action.kind === 'ConfigurationModification') {
    const action = p.action
    assert.equal(action.withdrawalExecutionMode, 'threshold_met')
    assert.equal(action.rebateRate, 250_000n)
    assert.equal(action.rebateCap, 3_000_000n)
    assert.deepEqual(encodeAction(action), proposalBytes(tag).subarray(80, 144))
    assert.throws(() => encodeAction({ ...action, rebateRate: -1n }), /Invalid 64-bit integer/)
    assert.throws(() => encodeAction({ ...action, rebateCap: 1n << 64n }), /Invalid 64-bit integer/)
  }
  assert.equal(decodeProposal(proposalAddress,proposalBytes(tag,0,0,true)).targetIsVoter,true)
  assert.equal(decodeProposal(proposalAddress,proposalBytes(tag,0,0,false)).targetIsVoter,false)
  const bytes=proposalBytes(tag);assert.throws(()=>decodeProposal(proposalAddress,bytes.subarray(0,bytes.length-1)),/Truncated/)
  const corrupted=Buffer.from(bytes);corrupted[80]=255;assert.throws(()=>decodeProposal(proposalAddress,corrupted),/Invalid governance enum/)
})
for(const next of [false,true])for(const vouch of [false,true])test(`member optional pointers ${next}/${vouch}`,()=>{
  const m=decodeVotingMember(memberAddress,memberBytes({next,vouch}), 9n);assert.equal(m.status,'Active');assert.equal(m.fundedCycleStreak,3n);assert.equal(m.totalContributions,27_000_000n);assert.equal(m.isMaturedVoter,true);assert.equal(m.nextMember,next?proposalAddress:null)
  assert.throws(()=>decodeVotingMember(memberAddress,memberBytes({next,vouch}).subarray(0,20), 9n),/Truncated/)
})
test('withdrawal and discriminators reject malformed data',()=>{
 const withdrawal = decodeWithdrawal(proposalAddress, withdrawalBytes({ id: 42n, justification: 0xab }))
 assert.equal(withdrawal.amount, 5_000_000n)
 assert.equal(withdrawal.id, 42n)
 assert.equal(withdrawal.justificationHash, 'ab'.repeat(32))
 assert.equal(withdrawal.recipient, creator)
 assert.throws(()=>decodeWithdrawal(proposalAddress,withdrawalBytes().subarray(0,50)),/Truncated/)
 assert.equal(decodeWithdrawal(proposalAddress, withdrawalBytes({ status: 3 })).status, 'FundingFailed')
 assert.equal(decodeProposal(proposalAddress, proposalBytes(1, 5)).state, 'FundingFailed')
 assert.throws(() => decodeWithdrawal(proposalAddress, withdrawalBytes({ status: 6 })), /Invalid governance enum/)
 assert.throws(() => decodeProposal(proposalAddress, proposalBytes(1, 9)), /Invalid governance enum/)
 assert.throws(()=>decodeProposal(proposalAddress,memberBytes()),/Invalid Proposal discriminator/)
 assert.throws(()=>decodeVotingMember('invalid',memberBytes(), 9n),/Non-base58 character/)
 const b=memberBytes();b[72]=9;assert.throws(()=>decodeVotingMember(memberAddress,b, 9n),/Invalid governance enum/)
})
test('USDC parsing retains precision and rejects invalid/range inputs',()=>{
 assert.equal(parseUsdc('9007199254.740993'),9_007_199_254_740_993n)
 for(const v of ['-1','1.0000001','NaN','1e3','','18446744073709.551616'])assert.throws(()=>parseUsdc(v),/USDC|64-bit/)
})
test('required votes match critical supermajority and closure/eviction electorate rules',()=>{
 const s=snapshot(), p=s.proposals[0]
 p.deadlineCycle = p.votingCycle
 assert.equal(requiredVotes(s.pool,p),2)
 p.action={kind:'SetSpenderLimit',member:memberAddress,cap:1n};assert.equal(requiredVotes(s.pool,p),3)
 p.action={kind:'EvictMember',member:memberAddress};p.targetIsVoter=true;assert.equal(requiredVotes(s.pool,p),2)
 p.targetIsVoter=false;assert.equal(requiredVotes(s.pool,p),3)
 p.action={kind:'ClosePool'};s.pool.metrics!.fundedMemberCount=0;assert.equal(requiredVotes(s.pool,p),3)
 p.voteThreshold=0;assert.throws(()=>requiredVotes(s.pool,p),/Invalid proposal/)
 s.pool.metrics=null;assert.throws(()=>requiredVotes(s.pool,p),/current pool account/)
})
test('automation installation, invoke, uninstall, and vault actions bind specs, parent deployers, and origin', () => {
  const s = snapshot()
  const specHashHex = 'ab'.repeat(32)
  const installationAddress = proposalAddress
  const parentDeployer = PublicKey.findProgramAddressSync([Buffer.from('deployer_test')], new PublicKey(programId))[0].toBase58()
  const instance = PublicKey.findProgramAddressSync([Buffer.from('instance_test')], new PublicKey(programId))[0].toBase58()
  const implProgram = PublicKey.findProgramAddressSync([Buffer.from('impl_prog')], new PublicKey(programId))[0].toBase58()
  s.installations = [{
    address: installationAddress,
    pool: poolAddress,
    parentDeployer,
    deployerProgram: implProgram,
    implementationProgram: implProgram,
    instance,
    instanceAuthority: creator,
    dispatchAuthorityBump: 254,
    status: 'Prepared',
    approvedDeploymentSlot: 42n,
    programUpgradeAuthority: creator,
    generation: 0n,
    configRevision: 0n,
    configHashHex: '00'.repeat(32),
    governance: {
      voteThreshold: 6667,
      timelockSeconds: 60n,
      deadlineCycles: 1n,
      executionMode: 'threshold_met',
      maxPendingProposals: 2,
      pendingProposals: 1,
      proposalRentPayer: creator,
    },
    originatingProposal: proposalAddress, editRevision: 0n, queueTransition: 0n, enqueued: 0n, resolved: 0n,
  }]
  s.programDataByProgram = { [implProgram]: null }

  // Origin detection for automation-submitted proposals
  const autoProposal = decodeProposal(proposalAddress, (() => {
    const b = Buffer.from(proposalBytes(7, 0))
    new PublicKey(installationAddress).toBuffer().copy(b, 48)
    return b
  })(), new Set([installationAddress]))
  assert.equal(autoProposal.origin, 'automation')

  const action = { kind: 'InstallAutomation', installation: installationAddress, specHashHex } as const
  const proposal = { ...s.proposals[0], action, state: 'Executable' as const }
  assert.equal(requiredVotes(s.pool, proposal), 5)

  const [expectedSpec] = PublicKey.findProgramAddressSync([
    Buffer.from('automation_spec'), new PublicKey(poolAddress).toBuffer(), Buffer.from(specHashHex, 'hex'),
  ], new PublicKey(programId))
  const create = buildGovernanceTransaction(programId, creator, s, { kind: 'create', action })
  assert.equal(create.instructions[0].keys[5].pubkey.toBase58(), installationAddress)
  assert.equal(create.instructions[0].keys[6].pubkey.toBase58(), expectedSpec.toBase58())

  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'execute', proposal }), /timelock\/cycle delay/)
  s.pool.currentCycle = proposal.executableCycle
  const execute = buildGovernanceTransaction(programId, creator, s, { kind: 'execute', proposal })
  assert.equal(execute.instructions[0].keys[3].pubkey.toBase58(), installationAddress)
  assert.equal(execute.instructions[0].keys[4].pubkey.toBase58(), expectedSpec.toBase58())
  assert.equal(execute.instructions[0].keys[5].pubkey.toBase58(), parentDeployer)
  assert.equal(execute.instructions[0].keys[7].pubkey.toBase58(), implProgram)
  assert.equal(execute.instructions[0].keys[9].pubkey.toBase58(), instance)

  // Finalizing an automation-originated proposal marks installation writable to release pending_proposals
  const finalizeAuto = buildGovernanceTransaction(programId, creator, s, {
    kind: 'finalize',
    proposal: { ...autoProposal, executionMode: 'threshold_met', yesVotes: 10 },
  })
  assert.equal(finalizeAuto.instructions[0].keys[2].pubkey.toBase58(), installationAddress)
  assert.equal(finalizeAuto.instructions[0].keys[2].isWritable, true)

  const inst = s.installations[0]
  const spender = automationSpenderId(programId, inst)
  const limit = { ...proposal, actionBinding: inst.address, action: { kind: 'SetSpenderLimit' as const, member: spender, cap: 3_000_000n } }
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'execute', proposal: limit }), /Budget changes execute only at rollover/)
  inst.status = 'Active'
  const staleUninstall = { ...proposal, actionBinding: creator,
    action: { kind: 'UninstallAutomation' as const, installation: inst.address } }
  assert.throws(() => buildGovernanceTransaction(programId, creator, s,
    { kind: 'execute', proposal: staleUninstall }), /earlier installation/)
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'execute', proposal: limit }), /Budget changes execute only at rollover/)
  s.members[0].fundedCycle = s.pool.currentCycle
  const grant = buildGovernanceTransaction(programId, creator, s, { kind: 'create', action: limit.action }).instructions[0]
  assert.equal(grant.keys[5].pubkey.toBase58(), inst.address)
  assert.notEqual(spender, automationSpenderId(programId, { ...inst, generation: 1n }))
  assert.notEqual(spender, automationSpenderId(programId, { ...inst, approvedDeploymentSlot: 43n }))
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'spend', request: proposalAddress }), /not pending a capped spend/)

  // Missing installation snapshot escalates rather than evading failure
  s.installations = []
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'execute', proposal }), /installation missing/)
})
test('lifecycle uses cycle windows, finalization and both execution delays',()=>{
 const s=snapshot(),p=s.proposals[0]
 s.pool.currentCycle=8n;assert.equal(proposalEligibility(s.pool,p,s.now).status,'Queued');assert.equal(proposalEligibility(s.pool,p,s.now).canVote,false)
 s.pool.currentCycle=9n;assert.equal(proposalEligibility(s.pool,p,s.now).status,'Open');assert.equal(proposalEligibility(s.pool,p,s.now).canVote,true);assert.equal(proposalEligibility(s.pool,p,s.now).canFinalize,false)
 p.executionMode='threshold_met';p.yesVotes=4;assert.equal(proposalEligibility(s.pool,p,s.now).canFinalize,true)
 p.executionMode='on_deadline';s.pool.currentCycle=10n;assert.equal(proposalEligibility(s.pool,p,s.now).canFinalize,false)
 s.pool.currentCycle=11n;assert.equal(proposalEligibility(s.pool,p,s.now).canFinalize,true);assert.equal(proposalEligibility(s.pool,p,s.now).canVote,false)
 p.state='Executable';p.executableAfter=s.now+10n;assert.equal(proposalEligibility(s.pool,p,s.now).canExecute,false);assert.equal(proposalEligibility(s.pool,p,s.now+10n).canExecute,true)
 s.pool.currentCycle=10n;assert.equal(proposalEligibility(s.pool,p,s.now+10n).canExecute,false)
 p.state='Executed';assert.equal(proposalEligibility(s.pool,p,s.now).canFinalize,false)
 p.pool=creator;assert.throws(()=>proposalEligibility(s.pool,p,s.now),/another pool/);p.pool=poolAddress;assert.throws(()=>proposalEligibility(s.pool,p,-1n),/Invalid chain time/)
})
test('expired proposals use their deadline electorate and pass its PDA to finalization', () => {
 const s = snapshot(), p = s.proposals[0]
 s.pool.currentCycle = 14n
 s.cycleElectorates = { '10': { governanceVoters: 3, closureVoters: 3 } }
 const result = proposalEligibility(s.pool, p, s.now, s.cycleElectorates['10'])
 assert.equal(result.required, 4)
 assert.equal(result.passed, false)
 assert.equal(result.canFinalize, true)
 const tx = buildGovernanceTransaction(programId, creator, s, { kind: 'finalize', proposal: p })
 assert(tx.instructions[0].keys.at(-1)?.pubkey.equals(deriveCycleElectoratePda(new PublicKey(programId), new PublicKey(poolAddress), 10n)))
 assert.equal(tx.instructions[0].keys.at(-1)?.isWritable, false)
 assert.equal(proposalEligibility(s.pool, p, s.now).required, undefined)
 assert.equal(proposalEligibility(s.pool, p, s.now).passed, false)
 assert.throws(() => deriveCycleElectoratePda(new PublicKey(programId), new PublicKey(poolAddress), -1n), /64-bit/)
})
test('vote power handles funding, maturation, eviction, closure and lock rules',()=>{
 const s=snapshot(),m=s.members[0],a:ProposalAction={kind:'ApproveWithdrawal',request:proposalAddress}
 assert.equal(votingPower(s.pool,m,a).eligible,true);m.isPaused=true;assert.equal(votingPower(s.pool,m,a).eligible,true)
 m.isMaturedVoter=false;assert.equal(votingPower(s.pool,m,a).eligible,false);assert.equal(votingPower(s.pool,m,{kind:'ClosePool'}).eligible,true)
 s.pool.metrics!.votingMemberCount=0;assert.equal(votingPower(s.pool,m,a).eligible,false)
 assert.equal(votingPower(s.pool,m,{kind:'ClosePool'}).eligible,true)
 assert.equal(votingPower(s.pool,m,{kind:'ClosePool'},true).eligible,true)
 assert.equal(votingPower(s.pool,m,{kind:'EvictMember',member:memberAddress}).eligible,false)
 m.fundedCycle=8n;assert.equal(votingPower(s.pool,m,a).eligible,false)
 s.pool.metrics!.fundedMemberCount=0;assert.equal(votingPower(s.pool,m,{kind:'ClosePool'}).eligible,true)
 m.totalContributions=0n;assert.equal(votingPower(s.pool,m,{kind:'ClosePool'}).eligible,false)
 m.fundedCycle=9n;s.pool.metrics!.isLocked=true;assert.equal(votingPower(s.pool,m,a).eligible,false)
 m.status='Leaving';assert.equal(votingPower(s.pool,m,{kind:'ClosePool'}).eligible,false)
 assert.equal(votingPower(s.pool,undefined,a).eligible,false)
})
test('an empty mature electorate cannot finalize a regular proposal by threshold', () => {
 const s = snapshot(), p = s.proposals[0]
 p.deadlineCycle = p.votingCycle
 s.pool.metrics!.votingMemberCount = 0
 p.action = { kind: 'ApproveWithdrawal', request: proposalAddress }
 p.executionMode = 'threshold_met'
 assert.equal(proposalEligibility(s.pool, p, s.now).passed, false)
 assert.equal(proposalEligibility(s.pool, p, s.now).canFinalize, false)
 assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'finalize', proposal: p }), /cannot be finalized/)

 p.action = { kind: 'ClosePool' }
 assert.equal(requiredVotes(s.pool, p), 2)
 assert.equal(proposalEligibility(s.pool, p, s.now).passed, true)
 s.pool.metrics!.votingMemberCount = 1
 s.members[0].isMaturedVoter = false
 assert.equal(requiredVotes(s.pool, p), 2)
 assert.equal(votingPower(s.pool, s.members[0], p.action).eligible, true)
 assert.equal(votingPower(s.pool, s.members[0], p.action, true).eligible, true)
})
test('overdue cycle and rollover block governance outside testing mode',()=>{
 const s=snapshot(),p=s.proposals[0];s.pool.testingEnabled=false;s.pool.cycleStartedAt=s.now-60n;s.pool.cycleDurationSeconds=60n
 assert.equal(proposalEligibility(s.pool,p,s.now).cycleCurrent,false)
 s.pool.cycleStartedAt=s.now;s.pool.metrics!.rolloverCursor=memberAddress;assert.equal(proposalEligibility(s.pool,p,s.now).cycleCurrent,false)
})
test('action encoding validates configuration and account fields',()=>{
 const config=decodeProposal(proposalAddress,proposalBytes(2)).action
 assert.equal(encodeAction(config).length,64)
 assert.throws(()=>encodeAction({...config, voteThreshold:100} as ProposalAction),/Vote threshold/)
 assert.throws(()=>encodeAction({...config, cycleDurationSeconds:0n} as ProposalAction),/must be positive/)
 assert.throws(()=>encodeAction({...config, withdrawalExecutionMode:'invalid'} as ProposalAction),/Invalid execution mode/)
 assert.throws(()=>encodeAction({kind:'AdmitMember',candidateWallet:'invalid',vouchedBy:memberAddress}),/Non-base58 character/)
 assert.throws(()=>encodeAction({kind:'SetSpenderLimit',member:memberAddress,cap:-1n}),/64-bit/)
 assert.throws(()=>encodeAction({kind:'unknown'} as unknown as ProposalAction),/Unsupported/)
})
test('YES requires matching payment terms while NO remains available', () => {
  const s = snapshot()
  const proposal = decodeProposal(proposalAddress, proposalBytes(1))
  const vote = (approve = true) => buildGovernanceTransaction(programId, creator, s, { kind: 'vote', proposal, approve })
  const unavailable = { message: 'Cannot verify withdrawal amount, token account and mint. Refresh before approving.' }
  assert.throws(() => vote(), unavailable)
  assert.equal(vote(false).instructions[0].data[8], 0)
  const request = decodeWithdrawal(proposalAddress, withdrawalBytes())
  s.withdrawals = [request]
  assert.throws(() => vote(), unavailable)
  s.usdcMint = programId
  assert.equal(vote().instructions[0].data[8], 1)
  for (const change of [{ id: 1n }, { pool: creator }, { address: creator }, { recipient: s.pool.vault },
    { amount: 0n }, { requiresProposal: false }]) {
    s.withdrawals = [{ ...request, ...change }]
    assert.throws(() => vote(), unavailable)
  }
})

test('transaction create and vote use correct PDAs, instructions and privileges',()=>{
 const s=snapshot(), p=s.proposals[0]
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action:{kind:'ClosePool'}}),/independent closure ballot/)
 const tx=buildGovernanceTransaction(programId,creator,s,{kind:'create',action:p.action})
 assert.equal(tx.instructions[0].data.subarray(0,9).toString('hex'),createHash('sha256').update('global:create_proposal').digest().subarray(0,8).toString('hex')+'05')
 assert.equal(tx.instructions[0].keys[2].pubkey.toBase58(),memberAddress);assert.equal(tx.instructions[0].keys[0].isSigner,true)
 const evictTx=buildGovernanceTransaction(programId,creator,s,{kind:'create',action:{kind:'EvictMember',member:proposalAddress}})
 assert.equal(evictTx.instructions[0].keys.length,6);assert.equal(evictTx.instructions[0].keys[5].pubkey.toBase58(),proposalAddress)
 const vote=buildGovernanceTransaction(programId,creator,s,{kind:'vote',proposal:p,approve:true}).instructions[0]
 const receipt=PublicKey.findProgramAddressSync([Buffer.from('vote'),new PublicKey(p.address).toBuffer(),new PublicKey(memberAddress).toBuffer()],new PublicKey(programId))[0]
 assert.equal(vote.keys[4].pubkey.toBase58(),receipt.toBase58());assert.equal(vote.data[8],1)
 s.receipts.push({proposal:p.address,voter:memberAddress});assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'vote',proposal:p,approve:true}),/already voted/)
})
test('standalone execution builders match contract accounts and reject approved withdrawals',()=>{
 for(let tag=0;tag<6;tag++){
  const s=snapshot(),p=decodeProposal(proposalAddress,proposalBytes(tag,2));s.pool.currentCycle=11n;s.members[0].fundedCycle=11n;s.pool.metrics!.headMember=memberAddress
  if(tag===0){
    assert.equal(proposalEligibility(s.pool,p,s.now).canExecute,false)
    assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/Budget changes execute only at rollover/)
    continue
  }
  if(tag===1){
    s.withdrawals=[decodeWithdrawal(proposalAddress,withdrawalBytes())]
    assert.equal(proposalEligibility(s.pool,p,s.now).canExecute,false)
    assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/only at rollover/)
    assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'spend',request:proposalAddress}),/not pending a capped spend/)
    continue
  }
  const ix=buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}).instructions[0]
  const names=['execute_spender_limit','spend','execute_configuration_modification','execute_close_pool','execute_evict_member','execute_admit_member']
  assert.deepEqual(ix.data,createHash('sha256').update(`global:${names[tag]}`).digest().subarray(0,8))
  assert.equal(ix.keys[0].isSigner,true)
  assert.equal(ix.keys[tag===0||tag===2?1:2].pubkey.toBase58(),poolAddress)
  if (tag === 3) {
    const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), new PublicKey(poolAddress).toBuffer()], new PublicKey(programId))
    assert(ix.keys[4].pubkey.equals(control) && ix.keys[4].isWritable)
    assert.equal(ix.keys[5].pubkey.toBase58(), s.pool.vault)
  }
  if(tag===4){assert.equal(ix.keys[5].pubkey.toBase58(),programId);assert.equal(ix.keys[7].pubkey.toBase58(),programId);assert.equal(ix.keys[5].isWritable,false)}
  if(tag===5){assert.equal(ix.keys[4].pubkey.toBase58(),memberAddress)}
 }
})
test('transaction builders reject ineligible actions before signing',()=>{
 const s=snapshot(),p=s.proposals[0]
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/not executable/)
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'finalize',proposal:p}),/cannot be finalized/)
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'vote',proposal:p,approve:'yes' as unknown as boolean}),/boolean/)
 s.members=[];assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action:p.action}),/active pool membership/)
 s.pool.currentCycle=11n;p.state='Executable';p.action={kind:'ApproveWithdrawal',request:proposalAddress};assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/only at rollover/)
 p.action={kind:'EvictMember',member:memberAddress};assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/not an active member/)
})
test('governance fetch escalates RPC/missing account and owner failures',async()=>{
 const missing={getAccountInfo:async()=>null};await assert.rejects(()=>fetchGovernance(missing as never,programId,poolAddress),/Pool account missing/)
 const wrong={getAccountInfo:async()=>({owner:new PublicKey(creator)})};await assert.rejects(()=>fetchGovernance(wrong as never,programId,poolAddress),/owned by another program/)
 const failed={getAccountInfo:async()=>{throw new Error('RPC unavailable')}};await assert.rejects(()=>fetchGovernance(failed as never,programId,poolAddress),/RPC unavailable/)
 await assert.rejects(()=>fetchGovernance(missing as never,'invalid',poolAddress),/Non-base58 character/)
})

test('spender cycles preserve exact cap and spend and reject malformed accounts', () => {
  const bytes = spenderCycleBytes({ cap: 9_007_199_254_740_993n, spent: 9_007_199_254_740_994n })
  assert.deepEqual(decodeSpenderCycle(proposalAddress, bytes), {
    address: proposalAddress, pool: poolAddress, member: memberAddress, cycle: 9n,
    cap: 9_007_199_254_740_993n, spent: 9_007_199_254_740_994n,
  })
  assert.throws(() => decodeSpenderCycle(proposalAddress, bytes.subarray(0, -1)), /Truncated governance account/)
  assert.throws(() => decodeSpenderCycle(proposalAddress, withdrawalBytes()), /Invalid SpenderCycle discriminator/)
  assert.throws(() => decodeSpenderCycle('invalid', bytes), /Non-base58 character/)
})

test('treasury reads confirmed scoped accounts and rejects mismatched RPC responses', async () => {
  const disc = (name: string) => toBase58(createHash('sha256').update(`account:${name}`).digest().subarray(0, 8))
  const owner = new PublicKey(programId)
  const accounts = (data?: Buffer, address = proposalAddress) => ({
    context: { slot: 12 }, value: data ? [{ pubkey: new PublicKey(address), account: { data } }] : [],
  })
  const connection = {
    getAccountInfoAndContext: async () => ({ context: { slot: 12 }, value: { owner, data: poolBytes() } }),
    getBlockTime: async (slot: number) => {
      assert.equal(slot, 12)
      return 1_790_000_000
    },
    getProgramAccounts: async (program: PublicKey, config: { withContext: boolean; commitment: string; filters: { memcmp: { bytes: string; offset: number } }[] }) => {
      assert.ok(program.equals(owner))
      assert.equal(config.commitment, 'confirmed')
      if (!config.withContext) {
        assert.equal(config.filters.at(-1)?.memcmp.bytes, poolAddress)
        return []
      }
      assert.equal(config.withContext, true)
      assert.deepEqual(config.filters[1].memcmp, { offset: 8, bytes: poolAddress })
      if (config.filters[0].memcmp.bytes === disc('SpenderCycle')) {
        assert.deepEqual(config.filters[2].memcmp, { offset: 72, bytes: toBase58(Buffer.from([9, 0, 0, 0, 0, 0, 0, 0])) })
        return accounts(spenderCycleBytes())
      }
      return accounts()
    },
  }
  const treasury = await fetchTreasury(connection as never, programId, poolAddress)
  assert.equal(treasury.limits[0].cycle, 9n)
  assert.equal(treasury.now, 1_790_000_000n)
  await assert.rejects(() => fetchTreasury(connection as never, programId, 'invalid'), /Non-base58 character/)
  const foreign = {
    ...connection,
    async getAccountInfoAndContext() {
      return { context: { slot: 12 }, value: { owner: new PublicKey(creator), data: poolBytes() } }
    },
  }
  await assert.rejects(() => fetchTreasury(foreign as never, programId, poolAddress), /owned by another program/)
  const wrongCycle = {
    ...connection,
    async getProgramAccounts(_program: PublicKey, config: { filters: { memcmp: { bytes: string } }[] }) {
      if (config.filters[0].memcmp.bytes !== disc('SpenderCycle')) return accounts()
      return accounts(spenderCycleBytes({ cycle: 8n }))
    },
  }
  await assert.rejects(() => fetchTreasury(wrongCycle as never, programId, poolAddress), /belongs to another cycle/)
  const otherPoolMember = memberBytes()
  new PublicKey(creator).toBuffer().copy(otherPoolMember, 8)
  const unrelated = {
    ...connection,
    async getProgramAccounts(_program: PublicKey, config: { filters: { memcmp: { bytes: string } }[] }) {
      if (config.filters[0].memcmp.bytes !== disc('Member')) return accounts()
      return accounts(otherPoolMember, memberAddress)
    },
  }
  await assert.rejects(() => fetchTreasury(unrelated as never, programId, poolAddress), /belongs to another pool/)
})

test('treasury retries across a cycle change and waits for matching confirmed slots', async () => {
  const owner = new PublicKey(programId)
  let poolReads = 0
  const cycleFilters: string[] = []
  const connection = {
    async getAccountInfoAndContext() {
      poolReads++
      const pool = poolBytes()
      if (poolReads > 1) pool.writeBigUInt64LE(10n, 156)
      return { context: { slot: 20 + poolReads }, value: { owner, data: pool } }
    },
    async getProgramAccounts(_program: PublicKey, config: { filters: { memcmp: { bytes: string; offset: number } }[] }) {
      if (!config.filters[0].memcmp || config.filters[0].memcmp.offset === 10) return []
      const cycleFilter = config.filters.find(filter => filter.memcmp.offset === 72)
      if (cycleFilter) cycleFilters.push(cycleFilter.memcmp.bytes)
      // The member list is stale on the second attempt, even after the filter has the new cycle.
      const slot = 20 + poolReads - (poolReads === 3 && !cycleFilter ? 1 : 0)
      return { context: { slot }, value: [] }
    },
    async getBlockTime(slot: number) {
      assert.equal(slot, 24)
      return null
    },
  }

  const treasury = await fetchTreasury(connection as never, programId, poolAddress)
  assert.equal(treasury.pool.currentCycle, 10n)
  assert.equal(treasury.now, null)
  assert.deepEqual(cycleFilters, [9, 10, 10].map(cycle => toBase58(Buffer.from([cycle, 0, 0, 0, 0, 0, 0, 0]))))

  await assert.rejects(() => fetchTreasury({
    ...connection,
    async getProgramAccounts() { return { context: { slot: 20 }, value: [] } },
  } as never, programId, poolAddress), /RPC did not provide treasury accounts from the same confirmed slot/)
})

test('admission uses proposer wallet for vouch and resolves inviter member at execution',()=>{
 const s=snapshot(), action:ProposalAction={kind:'AdmitMember',candidateWallet:poolAddress,vouchedBy:creator}
 const tx=buildGovernanceTransaction(programId,creator,s,{kind:'create',action})
 assert.equal(tx.instructions[0].data.subarray(41).toString('hex'),new PublicKey(creator).toBuffer().toString('hex'))
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action:{...action,vouchedBy:memberAddress}}),/own wallet address/)
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action:{...action,candidateWallet:creator}}),/Candidate must/)
 s.pool.metrics!.admissionMode='Open';assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action}),/Open pools/)
 s.pool.metrics!.admissionMode='InviteVouched';s.pool.memberCap=s.pool.memberCount;assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action}),/capacity reached/)
 const p=decodeProposal(proposalAddress,proposalBytes(5,2));s.pool.currentCycle=11n;s.members=[]
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'execute',proposal:p}),/Inviter is not/)
})
test('self eviction proposals reject before signing',()=>{
 const s=snapshot();assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'create',action:{kind:'EvictMember',member:memberAddress}}),/own eviction/)
})

test('decodeVotingMember decodes extended fields and enforces invariant validation',()=>{
 const m=decodeVotingMember(memberAddress,memberBytes({next:true,vouch:true,lastBenefitIndex:(1n << 64n) + 23n,cumulativeBenefitReceived:5_000_000n}), 9n)
 assert.equal(m.lastBenefitIndex,(1n << 64n) + 23n)
 assert.equal(m.cumulativeBenefitReceived,5_000_000n)
 assert.equal(m.surplusAmount,2_000_000n)
 assert.equal(m.surplusCycle,9n)
 assert.equal(m.closureClaimed,false)
 assert.equal(m.claimableSurplusEscrow,0n)
 assert.equal(m.vouchedBy,memberAddress)
 assert.equal(m.lineageDepth,1)
 assert.equal(m.vouchedCount,0)
 assert.equal(m.joinedCycle,2n)
 assert.equal(m.status,'Active')

 const corrupted=Buffer.from(memberBytes())
 corrupted[72]=99 // invalid role enum tag
 assert.throws(()=>decodeVotingMember(memberAddress,corrupted, 9n),/Invalid governance enum/)
})

test('member lifecycle actions build valid instructions and escalate invalid parameters',()=>{
 const s=snapshot()
 s.usdcMint=creator

 // 1. set_paused
 const pauseTx=buildGovernanceTransaction(programId,creator,s,{kind:'set_paused',paused:true})
 assert.equal(pauseTx.instructions[0].data[8],1)
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'set_paused',paused:'true' as any}),/must be a boolean/)
 assert.throws(()=>buildGovernanceTransaction(programId,poolAddress,s,{kind:'set_paused',paused:true}),/not a member/)
 s.members[0].status='Exited'
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'set_paused',paused:true}),/Only active members/)
 s.members[0].status='Active'

 // 2. leave_pool
 const leaveTx=buildGovernanceTransaction(programId,creator,s,{kind:'leave_pool'})
 assert.deepEqual(leaveTx.instructions[0].data.subarray(0,8),createHash('sha256').update('global:leave_pool').digest().subarray(0,8))
 assert.throws(()=>buildGovernanceTransaction(programId,poolAddress,s,{kind:'leave_pool'}),/not a member/)
 s.pool.metrics!.isClosing=true
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'leave_pool'}),/Cannot leave a pool that is already closing/)
 s.pool.metrics!.isClosing=false

 // 3. claim_closure_refund
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'claim_closure_refund'}),/Pool is not closing/)
 s.pool.metrics!.isClosing=true
 const closureTx=buildGovernanceTransaction(programId,creator,s,{kind:'claim_closure_refund'})
 assert.deepEqual(closureTx.instructions[0].data.subarray(0,8),createHash('sha256').update('global:claim_closure_refund').digest().subarray(0,8))
 s.members[0].closureClaimed=true
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'claim_closure_refund'}),/already been claimed/)
 s.members[0].closureClaimed=false
 s.pool.metrics!.isClosing=false

 // 4. claim_eviction_refund
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'claim_eviction_refund'}),/Only evicted members/)
 s.members[0].status='Evicted'
 assert.throws(()=>buildGovernanceTransaction(programId,creator,s,{kind:'claim_eviction_refund'}),/No escrowed surplus/)
 s.members[0].claimableSurplusEscrow=5_000_000n
 const evictionTx=buildGovernanceTransaction(programId,creator,s,{kind:'claim_eviction_refund'})
 const [control] = PublicKey.findProgramAddressSync([Buffer.from('control'), new PublicKey(s.pool.address).toBuffer()], new PublicKey(programId))
 for (const tx of [closureTx, evictionTx]) {
   assert.deepEqual(tx.instructions[0].keys.at(-1), { pubkey: control, isWritable: false, isSigner: false })
 }
 assert.deepEqual(evictionTx.instructions[0].data.subarray(0,8),createHash('sha256').update('global:claim_eviction_refund').digest().subarray(0,8))
})

test('only capped requests can be spent manually and scans block changes even in testing pools', () => {
  const s = snapshot()
  const capped = decodeWithdrawal(proposalAddress, withdrawalBytes({ requiresProposal: false }))
  s.withdrawals = [capped]
  const spend = { kind: 'spend', request: capped.address } as const
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, spend), /Insufficient remaining limit/)
  s.limits = [decodeSpenderCycle(proposalAddress, spenderCycleBytes({cap: 6_000_000n, spent: 1_000_000n}))]
  s.pool.metrics.withdrawalReserve = 66_000_000n
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, spend), /protected reserves/)
  s.pool.metrics.withdrawalReserve = 65_000_000n
  const [ix] = buildGovernanceTransaction(programId, creator, s, spend).instructions
  assert.deepEqual(ix.data, createHash('sha256').update('global:spend').digest().subarray(0, 8))
  assert.equal(ix.keys.at(-1)?.pubkey.toBase58(), programId)
  s.pool.metrics.scanningWithdrawals = true
  assert.equal(proposalEligibility(s.pool, s.proposals[0], s.now).cycleCurrent, false)
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, spend), /Finish cycle rollover/)
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'leave_pool' }), /Finish cycle rollover/)
  s.pool.metrics.scanningWithdrawals = false
  s.pool.metrics.pendingApprovals = 1n
  const close = decodeProposal(proposalAddress, proposalBytes(3, 2))
  assert.equal(proposalEligibility(s.pool, close, s.now).canExecute, true)
  s.pool.metrics.pendingApprovals = 0n
  assert.equal(proposalEligibility(s.pool, close, s.now).canExecute, true)
  s.withdrawals = [{ ...capped, requiresProposal: true, retryProposal: 7n }]
  assert.throws(() => buildGovernanceTransaction(programId, creator, s, { kind: 'create',
    action: { kind: 'ApproveWithdrawal', request: capped.address } }), /automatic replacement vote/)
})

test('member publication follows the committed cycle and checks immutable identity', () => {
  const bytes = memberBytes()
  bytes.writeBigUInt64LE(10n, 317)
  memberBytes({ paused: true }).copy(bytes, 325, 0, 317)
  assert.equal(decodeVotingMember(memberAddress, bytes, 9n).isPaused, false)
  assert.equal(decodeVotingMember(memberAddress, bytes, 10n).isPaused, true)
  assert.equal(decodeVotingMember(memberAddress, bytes, 11n).isPaused, true)
  bytes[325 + 40] ^= 1
  assert.throws(() => decodeVotingMember(memberAddress, bytes, 10n), { message: 'Member image identity mismatch' })
  assert.throws(() => decodeVotingMember(memberAddress, bytes.subarray(0, 317), 10n), { message: 'Truncated or unsupported Member account' })
})

test('proposal and withdrawal decoders require current allocations and retain ADR 11 states', () => {
  const bytes = proposalBytes(1, 8)
  const p = decodeProposal(proposalAddress, bytes)
  assert.equal(p.state, 'Failed')
  assert.equal(p.terms.group, 'Budget')
  assert.equal(p.terms.baseCycle, 8n)
  assert.equal(decodeWithdrawal(proposalAddress, withdrawalBytes({ status: 5 })).status, 'Outstanding')
  assert.throws(() => decodeProposal(proposalAddress, bytes.subarray(0, 234)), { message: 'Truncated or unsupported Proposal account' })
  assert.throws(() => decodeWithdrawal(proposalAddress, withdrawalBytes().subarray(0, 217)), { message: 'Truncated or unsupported WithdrawalRequest account' })
})

test('standing votes can change sides and cannot finalize on incomplete VTC', () => {
  const s = snapshot()
  const p = s.proposals[0]
  p.terms.tally = { available: 3, completed: 1, nextMember: null, turnoutBps: 6000 }
  p.executionMode = 'threshold_met'
  s.receipts = [{ proposal: p.address, voter: memberAddress, approve: true }]
  const vote = (approve: boolean) => buildGovernanceTransaction(programId, creator, s, { kind: 'vote', proposal: p, approve })
  assert.throws(() => vote(true), /already voted/)
  assert.equal(vote(false).instructions[0].data[8], 0)
  s.pool.currentCycle = 11n
  assert.equal(proposalEligibility(s.pool, p, s.now).canFinalize, false)
  p.terms.tally.completed = 2
  assert.equal(proposalEligibility(s.pool, p, s.now).passed, true)
  p.terms.tally.available = 1
  assert.throws(() => proposalEligibility(s.pool, p, s.now), /Invalid proposal tally/)
})
