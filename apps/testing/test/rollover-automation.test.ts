import assert from 'node:assert/strict'
import test from 'node:test'
import { Keypair, PublicKey } from '@solana/web3.js'
import { rolloverAutomationAccounts } from '../../shared/rollover-automation.ts'

const address = () => Keypair.generate().publicKey
const pool = address()
const programId = address()
const derive = (seed: string, ...keys: Buffer[]) => PublicKey.findProgramAddressSync(
  [Buffer.from(seed), ...keys], programId,
)[0]
const link = {
  pool, instance: address(), parentDeployer: address(), deployerProgram: address(),
  implementationProgram: address(), originatingProposal: address(),
}
const installation = derive('automation_installation', pool.toBuffer(), link.instance.toBuffer())
const staged = { installation, specHash: Array.from({ length: 32 }, (_, i) => i) }
const spec = derive('automation_spec', pool.toBuffer(), Buffer.from(staged.specHash))
const dispatch = derive('automation_dispatch', installation.toBuffer())
const programData = PublicKey.findProgramAddressSync(
  [link.implementationProgram.toBuffer()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
)[0]
const roles = [
  { pubkey: link.instance, isWritable: true },
  { pubkey: link.parentDeployer, isWritable: false },
]
const program = {
  programId,
  account: {
    automationInstallation: { fetch: async (key: PublicKey, commitment: string) => {
      assert.equal(commitment, 'confirmed')
      assert(key.equals(installation))
      return link
    } },
    automationProposalSpec: { fetch: async (key: PublicKey, commitment: string) => {
      assert.equal(commitment, 'confirmed')
      assert(key.equals(spec))
      return { pool, spec: { installation, calls: [{ accounts: roles }, { accounts: roles.slice(1) }] } }
    } },
  },
}

test('lifecycle plans bind deployment, dispatch and provider accounts without external signers', async () => {
  for (const action of [{ installAutomation: staged }, { configureAutomation: staged }]) {
    const metas = await rolloverAutomationAccounts(program, pool, action)
    assert.deepEqual(metas.map(m => m.pubkey), [
      installation, spec, link.implementationProgram, programData, dispatch,
      link.parentDeployer, link.deployerProgram, link.instance,
    ])
    assert.deepEqual(metas.map(m => m.isWritable), [true, false, false, false, false, true, false, true])
    assert(metas.every(m => !m.isSigner))
  }
  assert.deepEqual(await rolloverAutomationAccounts(program, pool, { uninstallAutomation: { installation } }), [
    { pubkey: installation, isWritable: true, isSigner: false },
  ])
  const invoke = await rolloverAutomationAccounts(program, pool, { invokeAutomation: staged })
  assert.deepEqual(invoke.slice(0, 5).map(m => m.pubkey), [installation, spec, link.implementationProgram, programData, dispatch])
  assert.deepEqual(invoke.slice(5), [...roles, roles[1]].map(role => ({ ...role, isSigner: false })))
})

test('automation planning rejects missing or ambiguous approvals and substituted accounts', async () => {
  await assert.rejects(rolloverAutomationAccounts(program, pool, {}), /Expected one automation lifecycle action/)
  await assert.rejects(rolloverAutomationAccounts(program, pool, {
    installAutomation: staged, invokeAutomation: staged,
  }), /Expected one automation lifecycle action/)
  await assert.rejects(rolloverAutomationAccounts(program, address(), { installAutomation: staged }), /Wrong automation installation/)
  await assert.rejects(rolloverAutomationAccounts(program, pool, {
    configureAutomation: { installation, specHash: [1] },
  }), /Invalid automation spec hash/)
  const broken = {
    programId,
    account: {
      ...program.account,
      automationProposalSpec: { fetch: async () => ({ pool, spec: { installation: address(), calls: [] } }) },
    },
  }
  await assert.rejects(rolloverAutomationAccounts(broken, pool, { invokeAutomation: staged }), /Wrong automation invocation spec/)
  const offline = { programId, account: { automationInstallation: { fetch: async () => { throw new Error('RPC failed') } } } }
  await assert.rejects(rolloverAutomationAccounts(offline, pool, { installAutomation: staged }), /RPC failed/)
})

import BN from 'bn.js'
import { settlementBatch, type SettlementProgram, type SettlementState } from '../../shared/rollover-settlement.ts'

test('settlement rejects stale, inactive, out-of-range and oversized action batches before signing', async () => {
  const signer = Keypair.generate()
  const cycle = new BN(3)
  const state: SettlementState = {
    active: true, phase: { actions: {} }, endingCycle: cycle, workCursor: new BN(0), unresolvedCount: new BN(1),
    locked: false, cutoff: new BN(100), plannedOperations: null, planNext: null,
    rebateRate: new BN(1), rebateCap: new BN(1), reservedRebate: new BN(0),
  }
  const account = {
    ...program.account,
    pool: { fetch: async () => ({ currentCycle: cycle, vault: address(), headMember: null }) },
    rolloverInventory: { fetch: async () => ({ ids: [new BN(0)] }) },
    proposal: { fetch: async () => ({
      state: { executable: {} }, executableCycle: cycle, executableAfter: new BN(90),
      action: { invokeAutomation: staged },
    }) },
    automationProposalSpec: { fetch: async () => ({ pool, spec: { installation, calls: [
      { accounts: Array.from({ length: 24 }, () => ({ pubkey: address(), isWritable: false })) },
    ] } }) },
  }
  const client = { programId, account } as unknown as SettlementProgram
  const run = (changes: Partial<SettlementState>, expected = cycle) =>
    settlementBatch(client, pool, address(), signer, { ...state, ...changes }, expected)
  await assert.rejects(run({}, new BN(2)), /Stale rollover cycle/)
  await assert.rejects(run({ active: false }), /Inactive rollover/)
  await assert.rejects(run({ workCursor: new BN(1) }), /Invalid action cursor/)
  await assert.rejects(run({}), /transaction account budget/)
  await assert.rejects(run({ phase: { completion: {} } }), /Invalid rollover settlement phase/)
})
