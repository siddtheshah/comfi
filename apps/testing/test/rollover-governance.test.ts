import assert from 'node:assert/strict'
import test from 'node:test'
import BN from 'bn.js'
import { PublicKey } from '@solana/web3.js'
import { rolloverGovernanceAccounts as accounts } from '../../shared/rollover-governance.ts'

const [programId, pool, member, installation, implementationProgram, wallet] = Array.from(
  { length: 6 }, (_, i) => new PublicKey(Buffer.alloc(32, i + 1)),
)
const ending = new BN(7)
const cycle = PublicKey.findProgramAddressSync(
  [Buffer.from('cycle'), pool.toBuffer(), member.toBuffer(), Buffer.from([8, 0, 0, 0, 0, 0, 0, 0])], programId,
)[0]
const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true })
const program = { programId, account: {} }
const limit = { setSpenderLimit: { member } }

test('limit builders bind the next cycle and use the approved automation installation', async () => {
  assert.deepEqual(await accounts(program, pool, { action: limit }, ending), [writable(member), writable(cycle)])
  const automation = { programId, account: { automationInstallation: {
    async fetch(key: PublicKey, commitment: 'confirmed') {
      assert.ok(key.equals(installation))
      assert.equal(commitment, 'confirmed')
      return { implementationProgram }
    },
  } } }
  const data = PublicKey.findProgramAddressSync([implementationProgram.toBuffer()],
    new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0]
  const result = await accounts(automation, pool, { action: limit, actionBinding: installation }, ending)
  assert.deepEqual(result.map(meta => meta.pubkey), [installation, implementationProgram, data, cycle])
  assert.deepEqual(result.map(meta => meta.isWritable), [false, false, false, true])
  assert.equal(result.some(meta => meta.isSigner), false)
  assert.equal(ending.toNumber(), 7)
})

test('admission uses the two member PDAs, eviction only its target and configuration no extras', async () => {
  const derive = (key: PublicKey) => writable(PublicKey.findProgramAddressSync(
    [Buffer.from('member'), pool.toBuffer(), key.toBuffer()], programId,
  )[0])
  const action = { admitMember: { candidateWallet: wallet, vouchedBy: member } }
  assert.deepEqual(await accounts(program, pool, { action }, ending), [derive(member), derive(wallet)])
  assert.deepEqual(await accounts(program, pool, { action: { evictMember: { member } } }, ending), [writable(member)])
  assert.deepEqual(await accounts(program, pool, { action: { configurationModification: {} } }, ending), [])
})

test('governance planner rejects unrepresentable cycles, missing installation lookup and ambiguous actions', async () => {
  for (const cycle of [new BN(-1), new BN('18446744073709551615')]) {
    await assert.rejects(accounts(program, pool, { action: limit }, cycle), /Spender limit requires a valid next cycle/)
  }
  await assert.rejects(accounts(program, pool, { action: limit, actionBinding: installation }, ending),
    /Missing automation installation IDL/)
  await assert.rejects(accounts(program, pool, { action: { ...limit, configurationModification: {} } }, ending),
    /Expected one governance action/)
  await assert.rejects(accounts(program, pool, { action: { evictMember: { member } }, actionBinding: installation }, ending),
    /Expected one governance action/)
})

test('accepted limit publication does not depend on the approved provider still being available', async () => {
  assert.deepEqual(await accounts(program, pool, { action: limit, actionBinding: installation }, ending, true), [writable(cycle)])
  assert.deepEqual(await accounts(program, pool, { action: limit }, ending, true), [writable(member), writable(cycle)])
})
