import { effectiveThreshold } from '../../shared/rollover-governance.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import BN from 'bn.js'
import anchor from '@coral-xyz/anchor'
import { Keypair, PublicKey } from '@solana/web3.js'
import { chainSeconds, closureSchedule, rolloverOperator } from '../../shared/rollover-operator.ts'
import { processPoolCycleRoll } from '../../../scripts/crank-keeper.mjs'
import { executeAction } from '../src/backend/localnet.ts'

const load = (name: string) => JSON.parse(readFileSync(new URL('../../../fixtures/adr11/' + name, import.meta.url), 'utf8'))
const records = load('accounts.json')
const pool = new PublicKey(records.Pool[0].address)
const { programId, coder } = new anchor.Program(load('comfi.json'), { connection: {} })
const record = (name: string) => coder.accounts.decode(name[0].toLowerCase() + name.slice(1), Buffer.from(records[name][0].data, 'base64'))
const clock = Buffer.alloc(40)
clock.writeBigInt64LE(1_800_000_000n, 32)

function fixture() {
  const current = record('Pool'), control = record('Control'), work = record('RolloverProgress')
  current.ballot.winningDeadline = new BN(0)
  current.cycleStartedAt = new BN(1_800_090_000)
  const connection = {
    getMultipleAccountsInfo: async () => [current, control, work, clock].map(data => ({ owner: programId, data })),
    getSlot: async () => 123, getBlockTime: async () => 1_800_000_000,
  }
  const program = {
    programId, provider: { connection },
    coder: { accounts: { decode: (name: string, data: unknown) => name === 'member' ? record('Member') : data } },
    account: {
      rolloverProgress: { fetch: async () => work },
      rebate: { fetchNullable: async () => null },
      pool: { fetch: async () => current },
      control: { fetch: async () => control },
    },
    methods: {},
  }
  return { program, current, control, work, item: { publicKey: pool, account: { ...current } } }
}

test('keeper resumes even before the next deadline and reconciles a timed out member write before peer publication', async () => {
  const { program, current, control, work, item } = fixture()
  const first = Keypair.generate(), peer = Keypair.generate()
  const member = new PublicKey(records.Member[0].address)
  const rebate = { amount: new BN(750000), cycle: current.currentCycle, cranker: peer.publicKey }
  const staged = coder.accounts.decode('pool', work.stagedPool)
  staged.rolloverCursor = member
  staged.rolloverPrevMember = null
  const { layout } = coder.accounts.accountLayouts.get('pool')
  layout.encode(staged, work.stagedPool, 8)
  program.coder.accounts.decode = (name, data) => Buffer.isBuffer(data) ? coder.accounts.decode(name, data) : data
  program.provider.connection.getAccountInfo = async () => ({ owner: programId, data: Buffer.from(records.Member[0].data, 'base64') })
  control.phase = work.phase = { members: {} }
  let writes = 0
  program.account.rebate.fetchNullable = async () => rebate
  program.methods.rollCycle = expected => {
    const method = {
      accounts(keys) {
        assert.ok(keys.control.equals(new PublicKey(records.Control[0].address)))
        assert.ok(keys.cranker.equals(writes ? peer.publicKey : first.publicKey))
        return method
      },
      remainingAccounts(accounts) {
        assert.equal(accounts.length, 1)
        assert.ok(accounts[0].isWritable)
        if (!writes) assert.ok(accounts[0].pubkey.equals(member))
        return method
      },
      preInstructions: () => method, signers: () => method,
      rpc: async () => {
        assert.ok(expected.batch.eq(control.batch))
        control.batch = control.batch.addn(1)
        if (expected.phase.members) {
          writes++
          control.phase = work.phase = { completion: {} }
          throw new Error('confirmation timed out')
        }
        assert.ok(expected.phase.completion)
        current.currentCycle = current.currentCycle.addn(1)
        work.active = current.scanningWithdrawals = false
        work.lastCompletedOperations = work.pendingOperations
        control.phase = work.phase = { completed: {} }
        control.owner = { open: {} }
        return 'published'
      },
    }
    return method
  }
  const partial = await processPoolCycleRoll(program, item, first, { skipBalanceCheck: true, maxBatches: 1 })
  assert.equal(partial.reconciled, 1)
  assert.equal(partial.rolled, false)
  assert.equal(partial.costs.estimatedRebate, '750000')
  const done = await processPoolCycleRoll(program, item, peer, { skipBalanceCheck: true })
  assert.equal(done.rolled, true)
  assert.equal(done.tx, 'published')
  assert.equal(done.costs.earnedRebate, '750000')
  assert.equal(done.costs.confirmedRebate, '0')
  assert.equal(done.costs.rebateRecipient, peer.publicKey.toBase58())
  assert.equal(writes, 1)
})

test('recovery uses the winning deadline even without finalization or a progress account', async () => {
  const { current, control } = fixture()
  const now = 1_800_000_000
  current.ballot.winningDeadline = new BN(now)
  assert.equal(closureSchedule(current, control, now - 1).won, false)
  assert.equal(closureSchedule(current, control, now).queuedBoundary, '4')
  assert.equal(closureSchedule(current, control, now + 14399).recoveryDue, false)
  assert.equal(closureSchedule(current, control, now + 14400).recoveryDue, true)
  control.owner = { open: {} }
  assert.equal(closureSchedule(current, control, now + 14400).owed, false)
  current.cycleStartedAt = new BN(now - 86400)
  assert.equal(closureSchedule(current, control, now + 14400).queuedBoundary, '5')
  control.queuedBoundary = new BN(6)
  assert.throws(() => closureSchedule(current, control, now), /Inconsistent/)
  assert.throws(() => closureSchedule(current, control, -1), /Invalid chain time/)
  await assert.rejects(chainSeconds({ getSlot: async () => 1, getBlockTime: async () => null }), /chain time/)
})

test('operator refuses premature recovery, invalid identifiers and missing console inputs', async () => {
  const { program } = fixture()
  const op = rolloverOperator(program, pool, Keypair.generate())
  await assert.rejects(op.recover(), /not due/)
  await assert.rejects(op.settle(new BN(-1)), /64-bit/)
  await assert.rejects(op.collect(new BN(1).shln(64)), /64-bit/)
  await assert.rejects(op.ballotAction('invalid'), /Invalid ballot/)
  for (const action of ['rollover_status', 'open_closure_ballot', 'vote_closure', 'finalize_closure_ballot',
    'recover_closure', 'settle_withdrawal', 'collect_rebate', 'materialize_successor']) {
    await assert.rejects(executeAction(action, {}), /Missing poolAddress/)
  }
  await assert.rejects(executeAction('create_proposal', { poolAddress: pool.toBase58(), actionKind: 'ClosePool' }), /open_closure_ballot/)
  await assert.rejects(executeAction('execute_spender_limit', { proposalAddress: pool.toBase58() }), /collective budget/)
})

test('payment ambiguity requires the exact paid receipt and an accepted budget', async () => {
  const { program } = fixture()
  const entry = record('Liability'), budget = record('Budget')
  const op = rolloverOperator(program, pool, Keypair.generate())
  program.account.liability = { fetch: async () => entry }
  program.account.budget = { fetch: async () => budget }
  let commit = false, calls = 0
  program.methods.settleWithdrawal = () => {
    const method = {
      accounts(keys) {
        assert.ok(keys.destination.equals(entry.destination) && keys.request.equals(entry.request))
        return method
      },
      signers: () => method,
      rpc: async () => {
        calls++
        entry.paid = commit
        throw new Error('no confirmation')
      },
    }
    return method
  }
  budget.decision = { staging: {} }
  await assert.rejects(op.settle(entry.index), /No accepted/)
  budget.decision = { accepted: {} }
  await assert.rejects(op.settle(entry.index), /no confirmation/)
  commit = true
  assert.deepEqual(await op.settle(entry.index), { tx: null, reconciled: true })
  await assert.rejects(op.settle(entry.index), /No accepted/)
  assert.equal(calls, 2)
  await assert.rejects(rolloverOperator({ ...program, account: {
    proposal: { fetch: async () => record('Proposal') }, pool: program.account.pool,
  } }, pool, Keypair.generate()).successor(new PublicKey(records.Proposal[0].address)), /not due/)
})

test('keeper recovers an unstarted expired winner without proposal or payment reads', async () => {
  const { program, item, control, current } = fixture()
  current.ballot.winningDeadline = new BN(1_799_980_000)
  current.cycleStartedAt = new BN(1_799_800_000)
  current.scanningWithdrawals = false
  item.account = { ...current }
  control.owner = { open: {} }
  control.phase = { idle: {} }
  program.provider.connection.getMultipleAccountsInfo = async () =>
    [current, control, null, clock].map(data => data && ({ owner: programId, data }))
  let sent = false
  program.methods.recoverClosure = expected => {
    assert.equal(expected.cycle.toString(), '3')
    assert.equal(expected.batch.toString(), control.batch.toString())
    const method = {
      accounts(keys) {
        assert.deepEqual(Object.keys(keys).sort(), ['control', 'cranker', 'pool', 'progress'])
        return method
      },
      signers: () => method,
      rpc: async () => {
        sent = true
        current.isClosing = true
        control.owner = { closure: {} }
        throw new Error('timeout')
      },
    }
    return method
  }
  const result = await processPoolCycleRoll(program, item, Keypair.generate(), { skipBalanceCheck: true })
  assert.ok(sent && result.recovered && result.sealed && result.reconciled)
  assert.equal(result.rolled, false)
})

test('operator vote terms apply the same proposal floors as the on-chain tally', () => {
  const proposal = record('Proposal')
  proposal.voteThreshold = 5001
  for (const name of ['setSpenderLimit', 'configurationModification', 'evictMember', 'installAutomation']) {
    assert.equal(effectiveThreshold({ ...proposal, action: { [name]: {} } }), 6667)
  }
  assert.equal(effectiveThreshold({ voteThreshold: 100, action: { approveWithdrawal: {} } }), 5001)
  assert.equal(effectiveThreshold({ voteThreshold: 8000, action: { setSpenderLimit: {} } }), 8000)
})

test('vote terms reject invalid stored thresholds and ambiguous action tags', () => {
  for (const voteThreshold of [99, 10000.1, 10001, NaN, 5001.5]) {
    assert.throws(() => effectiveThreshold({ voteThreshold, action: { closePool: {} } }), /Invalid vote threshold/)
  }
  for (const action of [{}, { unknown: {} }, { closePool: null }, { closePool: {}, evictMember: {} }]) {
    assert.throws(() => effectiveThreshold({ voteThreshold: 5001, action }), /Invalid proposal action/)
  }
})
