import test from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { closureVotes, fetchOperatorState, closureStatus, effectiveWithdrawalStatus, decodeControl, decodeExecutionReceipt, decodeRebate, decodeRolloverProgress, decodeWithdrawal, DISCRIMINATORS } from '../src/rollover.js'
import type { AddressInfo } from 'node:net'
import { Connection, PublicKey } from '@solana/web3.js'
import {
  createSolanaComfiClient,
  describeOperator,
  decodeMember,
  decodePoolSummary,
  decodeProposal,
  formatUsdc,
  prepareActionLink,
  validateClientConfig,
  type ComfiRpcClient,
} from '../src/comfi-client.js'
import {
  COMFI_MCP_TOOLS,
  ComfiMcpServer,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  createLocalHttpServer,
} from '../src/mcp-server.js'

const SAMPLE_PROGRAM_ID = '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP'
const SAMPLE_POOL_ADDRESS = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const SAMPLE_WALLET = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toBase58()

function createMockClient(): ComfiRpcClient {
  const config = validateClientConfig({
    rpcUrl: 'http://127.0.0.1:8899',
    programId: SAMPLE_PROGRAM_ID,
    appUrl: 'http://127.0.0.1:5173',
  })

  return {
    getConfig: () => ({ ...config }),
    async getNetworkStatus() {
      return {
        rpcUrl: config.rpcUrl,
        programId: config.programId,
        slot: 12345,
        blockTime: 1764640000,
        programDeployed: true,
      }
    },
    async listPools() {
      return [
        {
          address: SAMPLE_POOL_ADDRESS,
          id: 1,
          creator: SAMPLE_WALLET,
          vault: SAMPLE_WALLET,
          vaultBalanceUsdc: '$250.00 USDC',
          vaultBalanceAtomic: '250000000',
          memberCap: 10,
          memberCount: 4,
          minimumDepositUsdc: '$25.00 USDC',
          memberObligationUsdc: '$50.00 USDC',
          voteThresholdBps: 6000,
          currentCycle: '3',
          cycleDurationSeconds: '604800',
          cycleStartedAt: '1764600000',
          isCycleOverdue: false,
          quorumHealth: { participationBps: 7500, satisfied: true },
          metrics: null,
        },
      ]
    },
    async getPoolGovernance(poolAddress: string) {
      const pools = await this.listPools()
      return {
        pool: { ...pools[0], address: poolAddress },
        proposals: [],
        members: [],
      }
    },
    async getMemberStatus(poolAddress: string, walletAddress: string) {
      return {
        poolAddress,
        walletAddress,
        member: null,
      }
    },
  }
}

test('formatUsdc formats atomic USDC amounts cleanly', () => {
  assert.equal(formatUsdc(0n), '$0.00 USDC')
  assert.equal(formatUsdc(1_500_000n), '$1.5 USDC')
  assert.equal(formatUsdc(250_000_000n), '$250.00 USDC')
})

test('prepareActionLink builds valid browser signing deep-links and rejects invalid args', () => {
  const link = prepareActionLink('http://127.0.0.1:5173/', {
    action: 'vote',
    poolAddress: SAMPLE_POOL_ADDRESS,
    proposalId: 4,
    voteChoice: 'yes',
    walletAddress: SAMPLE_WALLET,
  })
  assert.equal(link.requiresWalletSignature, true)
  assert.ok(link.url.startsWith('http://127.0.0.1:5173/?'))
  const parsed = new URL(link.url)
  assert.equal(parsed.searchParams.get('comfiAction'), 'vote')
  assert.equal(parsed.searchParams.get('pool'), SAMPLE_POOL_ADDRESS)
  assert.equal(parsed.searchParams.get('proposalId'), '4')
  assert.equal(parsed.searchParams.get('choice'), 'yes')
  assert.equal(parsed.searchParams.get('wallet'), SAMPLE_WALLET)

  assert.throws(
    () =>
      prepareActionLink('http://127.0.0.1:5173', {
        action: 'vote',
        poolAddress: SAMPLE_POOL_ADDRESS,
        proposalId: 4,
      }),
    /voteChoice/
  )

  assert.throws(
    () =>
      prepareActionLink('http://127.0.0.1:5173', {
        action: 'execute_proposal',
        poolAddress: 'not-a-pubkey',
        proposalId: 1,
      }),
    /Non-base58|Invalid public key/i
  )
})

test('ComfiMcpServer handles initialize, tools/list, tools/call, resources, and prompts', async () => {
  const server = new ComfiMcpServer(createMockClient())

  const init = await server.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' })
  assert.equal((init?.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSION)
  assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, MCP_SERVER_NAME)

  const toolsResp = await server.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const listed = (toolsResp?.result as { tools: typeof COMFI_MCP_TOOLS }).tools
  assert.equal(listed.length, COMFI_MCP_TOOLS.length)

  const listPools = await server.handleJsonRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'comfi_list_pools', arguments: {} },
  })
  const pools = (listPools?.result as { structuredContent: Array<{ id: number }> }).structuredContent
  assert.equal(pools.length, 1)
  assert.equal(pools[0].id, 1)

  const prep = await server.handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'comfi_prepare_action_link',
      arguments: {
        action: 'roll_cycle',
        poolAddress: SAMPLE_POOL_ADDRESS,
      },
    },
  })
  const prepared = (prep?.result as { structuredContent: { url: string } }).structuredContent
  assert.ok(prepared.url.includes('comfiAction=roll_cycle'))

  const configRes = await server.handleJsonRpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'resources/read',
    params: { uri: 'comfi://config' },
  })
  assert.ok(JSON.stringify(configRes?.result).includes(SAMPLE_PROGRAM_ID))

  const promptRes = await server.handleJsonRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'prompts/get',
    params: { name: 'audit-pool-governance', arguments: { poolAddress: SAMPLE_POOL_ADDRESS } },
  })
  assert.ok(JSON.stringify(promptRes?.result).includes(SAMPLE_POOL_ADDRESS))
})

test('Local HTTP bridge serves /health, /tools, /mcp, and /tools/:name', async () => {
  const server = new ComfiMcpServer(createMockClient())
  const httpServer = createLocalHttpServer(server)

  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  try {
    const health = await fetch(`${base}/health`).then(r => r.json() as Promise<{ status: string }>)
    assert.equal(health.status, 'ok')

    const tools = await fetch(`${base}/tools`).then(r => r.json() as Promise<{ tools: unknown[] }>)
    assert.equal(tools.tools.length, COMFI_MCP_TOOLS.length)

    const rpc = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
    }).then(r => r.json() as Promise<{ id: number; result: Record<string, unknown> }>)
    assert.equal(rpc.id, 10)
    assert.deepEqual(rpc.result, {})

    const restTool = await fetch(`${base}/tools/comfi_get_network_status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then(r => r.json() as Promise<{ structuredContent: { programDeployed: boolean } }>)
    assert.equal(restTool.structuredContent.programDeployed, true)
  } finally {
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  }
})

test('pool metrics include active and staged rebates and reject the previous layout', () => {
  const data = Buffer.alloc(825)
  createHash('sha256').update('account:Pool').digest().copy(data, 0, 0, 8)
  // All six optional fields are absent, omitting three keys, one enum and two u64s.
  const offset = 592 - 33 - (3 * 32 + 1 + 2 * 8)
  data.writeBigUInt64LE(250_000n, offset)
  data.writeBigUInt64LE(3_000_000n, offset + 8)
  data.writeBigUInt64LE(500_000n, offset + 16)
  data.writeBigUInt64LE(4_000_000n, offset + 24)
  data[offset + 32] = 1
  data.writeBigUInt64LE(2_500_000n, offset + 33)
  data.writeBigUInt64LE(4n, offset + 41)
  const { metrics } = decodePoolSummary(SAMPLE_POOL_ADDRESS, data, 0n)
  assert.equal(metrics?.rebateRateAtomic, '250000')
  assert.equal(metrics?.rebateCapAtomic, '3000000')
  assert.equal(metrics?.pendingRebateRateAtomic, '500000')
  assert.equal(metrics?.pendingRebateCapAtomic, '4000000')
  assert.equal(metrics?.scanningWithdrawals, true)
  assert.equal(metrics?.withdrawalReserveAtomic, '2500000')
  assert.equal(metrics?.pendingApprovals, '4')
  assert.throws(() => decodePoolSummary(SAMPLE_POOL_ADDRESS, data.subarray(0, 649), 0n),
    { message: 'Invalid pool account data length: 649 bytes (expected 825 or 905).' })
})

test('configuration rebates precede vote counts and require both complete amounts', () => {
  const data = Buffer.alloc(314)
  createHash('sha256').update('account:Proposal').digest().copy(data, 0, 0, 8)
  data[80] = 2
  data.writeBigUInt64LE(250_001n, 128)
  data.writeBigUInt64LE(3_000_000n, 136)
  data.writeUInt32LE(8, 144)
  data.writeUInt32LE(2, 148)
  const proposal = decodeProposal(SAMPLE_POOL_ADDRESS, data)
  assert.equal(proposal.actionDetails.rebateRateUsdc, '$0.250001 USDC')
  assert.equal(proposal.actionDetails.rebateCapUsdc, '$3.00 USDC')
  assert.equal(proposal.yesVotes, 8)
  assert.equal(proposal.noVotes, 2)
  for (const end of [135, 143]) {
    assert.throws(() => decodeProposal(SAMPLE_POOL_ADDRESS, data.subarray(0, end)),
      { message: 'Truncated or unsupported Proposal account' })
  }
})

test('execution links bind the live proposal and reject one-time approvals', async () => {
  const base = 'http://127.0.0.1:5173'
  const args = { action: 'execute_proposal' as const, poolAddress: SAMPLE_POOL_ADDRESS, proposalId: 1 }
  const record = { pool: SAMPLE_POOL_ADDRESS, id: '1', kind: 'ApproveWithdrawal' as const, state: 'Executable' as const }
  assert.throws(() => prepareActionLink(base, args), /matching on-chain proposal/)
  assert.throws(() => prepareActionLink(base, args, record), /only at rollover/)
  assert.throws(() => prepareActionLink(base, args, { ...record, id: '2' }), /matching on-chain proposal/)
  assert.throws(() => prepareActionLink(base, args, { ...record, kind: 'ClosePool', state: 'Executed' }), /no longer executable/)
  assert.throws(() => prepareActionLink(base, args, { ...record, kind: 'SetSpenderLimit' }), { message: 'Budget proposals require collective rollover.' })
  assert.equal(prepareActionLink(base, args, { ...record, kind: 'AdmitMember' }).requiresWalletSignature, true)
  assert.equal(prepareActionLink(base, { ...args, action: 'roll_cycle' }).requiresWalletSignature, false)
  const client = createMockClient()
  const server = new ComfiMcpServer(client)
  await assert.rejects(server.callTool('comfi_prepare_action_link', { ...args, proposalId: null }), /non-negative integer/)
  await assert.rejects(server.callTool('comfi_prepare_action_link', args), /matching on-chain proposal/)
  const get = client.getPoolGovernance.bind(client)
  client.getPoolGovernance = async address => ({
    ...await get(address),
    proposals: [{ ...decodeProposal(SAMPLE_WALLET, account('Proposal', 314)), ...record }],
  })
  await assert.rejects(server.callTool('comfi_prepare_action_link', args), /only at rollover/)
})

function account(name: keyof typeof DISCRIMINATORS, size: number) {
  const data = Buffer.alloc(size)
  data.set(DISCRIMINATORS[name])
  return data
}

test('published member images follow the committed cycle and preserve identity', () => {
  const bytes = account('Member', 662)
  bytes.copy(bytes, 325, 0, 317)
  bytes.writeBigUInt64LE(5n, 317)
  bytes[325 + 73] = 1
  const member = (cycle: bigint) => decodeMember(SAMPLE_POOL_ADDRESS, bytes, cycle)
  for (const cycle of [undefined, -1n, 1n << 64n]) {
    assert.throws(() => member(cycle as bigint), { message: 'Expected a committed pool cycle in the u64 range' })
  }
  assert.equal(member(4n).isFunded, false)
  assert.equal(member(5n).isFunded, true)
  assert.equal(member(9n).isFunded, true)
  for (const offset of [8, 40, 150]) {
    bytes[325 + offset] = 1
    assert.throws(() => member(5n), { message: 'Member image identity mismatch' })
    bytes[325 + offset] = 0
  }
  assert.throws(() => decodeMember(SAMPLE_POOL_ADDRESS, bytes.subarray(0, 317), 5n),
    { message: 'Truncated or unsupported Member account' })
})

test('execution policy options precede the record and preserve u64 precision in MCP JSON', () => {
  const bytes = account('Proposal', 314)
  bytes[80] = 3 // ClosePool
  bytes[129] = 8 // Failed
  bytes.set([2, 1, 1, 0, 1, 0], 138) // Closure, blocking, Some(256), None
  bytes.writeBigUInt64LE(1n << 63n, 144)
  bytes[179] = 4 // Failed
  bytes[180] = 1 // WindowElapsed
  const proposal = decodeProposal(SAMPLE_POOL_ADDRESS, bytes)
  assert.equal(proposal.state, 'Failed')
  assert.equal(proposal.terms.group, 'Closure')
  assert.equal(proposal.terms.policy.deferCycles, 256)
  assert.equal(proposal.terms.baseCycle, '9223372036854775808')
  assert.equal(proposal.terms.runtime.disposition, 'Failed')
  assert.equal(proposal.terms.runtime.reason, 'WindowElapsed')
  assert.doesNotThrow(() => JSON.stringify(proposal))
  bytes[179] = 5
  assert.throws(() => decodeProposal(SAMPLE_POOL_ADDRESS, bytes), { message: 'Invalid governance enum tag.' })
})

test('versioned accounts reject mismatched pools, unknown schemas and invalid receipt tags', () => {
  const control = account('Control', 512)
  const pool = new PublicKey(SAMPLE_POOL_ADDRESS).toBytes()
  control.set(pool, 10)
  assert.throws(() => decodeControl(control, SAMPLE_POOL_ADDRESS), { message: 'Unsupported Control schema' })
  control[8] = 1
  assert.throws(() => decodeControl(control, SAMPLE_WALLET), { message: 'Control belongs to another pool' })
  const receipt = account('ExecutionReceipt', 256)
  receipt.set(pool, 10)
  receipt[8] = 1
  receipt[122] = 5
  assert.throws(() => decodeExecutionReceipt(receipt, SAMPLE_POOL_ADDRESS), { message: 'Invalid governance enum tag.' })
  const rebate = account('Rebate', 129)
  rebate.set(pool, 8)
  rebate.writeBigUInt64LE(125n, 120)
  assert.equal(decodeRebate(rebate, SAMPLE_POOL_ADDRESS).amount, 125n)
  assert.throws(() => decodeRebate(rebate, SAMPLE_WALLET), { message: 'Rebate belongs to another pool' })
  assert.throws(() => decodeRebate(rebate.subarray(0, -1), SAMPLE_POOL_ADDRESS),
    { message: 'Truncated or unsupported Rebate account' })
})

test('outstanding withdrawals identify the liability separately from failure evidence', () => {
  const data = account('WithdrawalRequest', 226)
  data[153] = 5
  data[159] = 1
  data[160] = 5
  data[161] = 1
  data.writeBigUInt64LE(42n, 162)
  const request = decodeWithdrawal(SAMPLE_POOL_ADDRESS, data)
  assert.equal(request.status, 'Outstanding')
  assert.equal(request.failure, 'BudgetRejected')
  assert.equal(request.liabilityIndex, 42n)
})

test('rollover rejects partial staged pools even with sufficient trailing padding', () => {
  const bytes = account('RolloverProgress', 1452)
  bytes.set(new PublicKey(SAMPLE_POOL_ADDRESS).toBytes(), 8)
  bytes.writeUInt32LE(824, 303) // All preceding optional fields absent
  assert.throws(() => decodeRolloverProgress(bytes, SAMPLE_POOL_ADDRESS), { message: 'Invalid staged pool size' })
})

test('member status checks both owners and wallet identity in the same RPC snapshot', async t => {
  const client = createSolanaComfiClient(createMockClient().getConfig())
  const program = new PublicKey(SAMPLE_PROGRAM_ID)
  const pool = new PublicKey(SAMPLE_POOL_ADDRESS)
  const wallet = new PublicKey(SAMPLE_WALLET)
  const [key] = PublicKey.findProgramAddressSync([Buffer.from('member'), pool.toBytes(), wallet.toBytes()], program)
  const root = { owner: wallet, data: Buffer.alloc(825) }
  createHash('sha256').update('account:Pool').digest().copy(root.data, 0, 0, 8)
  const member = { owner: wallet, data: account('Member', 662) }
  member.data.set(pool.toBytes(), 8)
  t.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async (keys: PublicKey[]) => {
    assert.deepEqual(keys, [pool, key])
    return [root, member]
  })
  const lookup = () => client.getMemberStatus(SAMPLE_POOL_ADDRESS, SAMPLE_WALLET)
  await assert.rejects(lookup, { message: 'Invalid pool account owner' })
  root.owner = program
  await assert.rejects(lookup, { message: 'Invalid member account owner' })
  member.owner = program
  await assert.rejects(lookup, { message: 'Member does not match pool and wallet' })
  member.data.set(wallet.toBytes(), 40)
  assert.equal((await lookup()).member?.address, key.toBase58())
})

test('operator state distinguishes staged, accepted and paid liabilities through closure', async t => {
  const program = new PublicKey(SAMPLE_PROGRAM_ID)
  const pool = new PublicKey(SAMPLE_POOL_ADDRESS)
  const connection = new Connection('http://127.0.0.1:8899')
  const seed = (id: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(id); return b }
  const located = (name: keyof typeof DISCRIMINATORS, size: number, key: string, ...indices: bigint[]) => {
    const [pubkey, bump] = PublicKey.findProgramAddressSync([Buffer.from(key), pool.toBytes(), ...indices.map(seed)], program)
    const data = account(name, size)
    data[8] = 1
    data[9] = bump
    data.set(pool.toBytes(), 10)
    return { pubkey, account: { owner: program, data } }
  }
  const c = located('Control', 512, 'control')
  c.account.data[42] = 1
  c.account.data.writeBigUInt64LE(7n, 44)
  const b = located('Budget', 256, 'budget', 7n)
  for (const offset of [58, 66, 74, 90]) b.account.data.writeBigUInt64LE(1n, offset)
  b.account.data.writeBigUInt64LE(7n, 42)
  b.account.data.writeBigUInt64LE(125n, 98)
  const l = located('Liability', 256, 'liability', 0n)
  l.account.data.writeBigUInt64LE(7n, 50)
  l.account.data.writeBigUInt64LE(125n, 58)
  l.account.data.set(pool.toBytes(), 74)
  t.mock.method(connection, 'getProgramAccounts', async (_: PublicKey, config: { filters: unknown[] }) =>
    config.filters.length === 1 ? [c, b, l] : [])
  const fetch = () => fetchOperatorState(connection, program, SAMPLE_POOL_ADDRESS)
  const request = { ...decodeWithdrawal(SAMPLE_POOL_ADDRESS, account('WithdrawalRequest', 226)),
    pool: SAMPLE_POOL_ADDRESS, amount: 125n, requiresProposal: true, status: 'Outstanding' as const,
    liabilityIndex: 0n, lastDueCycle: 0n }
  const staged = await fetch()
  assert.equal(staged.stagedLiabilities.length, 1)
  assert.equal(effectiveWithdrawalStatus(request, staged, false), 'Pending')
  assert.equal(effectiveWithdrawalStatus(request, staged, true), 'PoolClosed')
  assert.equal(closureStatus(staged, 100n, 150n, 99n).queuedBoundary, 0n)
  assert.equal(closureStatus(staged, 100n, 150n, 14499n).recoveryDue, false)
  assert.deepEqual(closureStatus(staged, 100n, 150n, 14500n),
    { won: true, queuedBoundary: 7n, recoveryAt: 14500n, recoveryDue: true, requiredYes: null })
  b.account.data[146] = 1
  c.account.data.writeBigUInt64LE(1n, 164)
  await assert.rejects(fetch, { message: 'Inconsistent accepted budget and liabilities' })
  b.account.data.writeBigUInt64LE(125n, 114)
  await assert.rejects(fetch, { message: 'Inconsistent outstanding reserves. Refresh operator state.' })
  c.account.data.writeBigUInt64LE(125n, 284)
  const accepted = await fetch()
  assert.equal(effectiveWithdrawalStatus(request, accepted, true), 'Outstanding')
  assert.throws(() => effectiveWithdrawalStatus({ ...request, amount: 1n }, accepted, false),
    { message: 'Withdrawal does not match accepted liability' })
  const client = createMockClient()
  const initial = await client.getPoolGovernance(SAMPLE_POOL_ADDRESS)
  client.getPoolGovernance = async () => ({ ...initial, operator: describeOperator(accepted, initial.pool, 100n),
    withdrawals: [{ address: SAMPLE_POOL_ADDRESS, liabilityIndex: '0', effectiveStatus: 'Outstanding' }] as typeof initial.withdrawals })
  const server = new ComfiMcpServer(client)
  const args = { action: 'settle_withdrawal', poolAddress: SAMPLE_POOL_ADDRESS, index: '0' }
  const payment = await server.callTool('comfi_prepare_action_link', args)
  assert.match(JSON.stringify(payment), /index=0/)
  await assert.rejects(server.callTool('comfi_prepare_action_link', { ...args, index: '18446744073709551616' }),
    { message: 'Expected a decimal u64 index.' })
  l.account.data[202] = 1
  b.account.data.writeBigUInt64LE(0n, 114)
  b.account.data.writeBigUInt64LE(125n, 122)
  c.account.data.writeBigUInt64LE(0n, 284)
  c.account.data[42] = 2
  const paid = await fetch()
  assert.equal(closureStatus(paid, 100n, 100n, 20000n).recoveryDue, false)
  client.getPoolGovernance = async () => ({ ...initial, operator: describeOperator(paid, initial.pool, 20000n) })
  await assert.rejects(server.callTool('comfi_prepare_action_link', args),
    { message: 'No accepted unpaid withdrawal at this index.' })
  b.account.data[9] ^= 1
  await assert.rejects(fetch, { message: 'Invalid Budget account' })
})

test('governance RPC returns serializable confirmed state and rejects a concurrent checkpoint', async t => {
  const client = createSolanaComfiClient(createMockClient().getConfig())
  const owner = new PublicKey(SAMPLE_PROGRAM_ID)
  const pool = new PublicKey(SAMPLE_POOL_ADDRESS)
  const root = { owner, data: Buffer.alloc(825) }
  createHash('sha256').update('account:Pool').digest().copy(root.data, 0, 0, 8)
  const [pubkey, bump] = PublicKey.findProgramAddressSync([Buffer.from('control'), pool.toBytes()], owner)
  const data = account('Control', 512)
  data[8] = 1
  data[9] = bump
  data.set(pool.toBytes(), 10)
  const final = { owner, data: Buffer.from(data) }
  t.mock.method(Connection.prototype, 'getMultipleAccountsInfoAndContext', async () =>
    ({ context: { slot: 100 }, value: [root, { owner, data }] }))
  t.mock.method(Connection.prototype, 'getMultipleAccountsInfo', async () => [root, final])
  t.mock.method(Connection.prototype, 'getProgramAccounts', async (_: PublicKey, opts: { filters: unknown[] }) =>
    opts.filters.length === 1 ? [{ pubkey, account: { owner, data } }] : [])
  t.mock.method(Connection.prototype, 'getTokenAccountBalance', async () => ({ value: { amount: '10' } }))
  t.mock.method(Connection.prototype, 'getBlockTime', async () => 14500)
  const state = await client.getPoolGovernance(SAMPLE_POOL_ADDRESS)
  assert.equal(state.operator?.control?.owner, 'Open')
  assert.equal(state.operator?.chainTime, '14500')
  assert.doesNotThrow(() => JSON.stringify(state))
  final.data.writeBigUInt64LE(1n, 332)
  await assert.rejects(client.getPoolGovernance(SAMPLE_POOL_ADDRESS),
    { message: 'Rollover changed during lookup. Refresh operator state.' })
})

test('ballot review links bind sequence and refuse stale votes or premature recovery', async () => {
  const client = createMockClient()
  const initial = await client.getPoolGovernance(SAMPLE_POOL_ADDRESS)
  const ballot = { sequence: '3', result: 'Voting', openedAt: '1', deadline: '100' }
  const operator = { chainTime: '99', control: { owner: 'Rollover', transition: '8' }, ballot, votes: [],
    closure: { won: false, recoveryDue: false } } as unknown as ReturnType<typeof describeOperator>
  client.getPoolGovernance = async () => ({ ...initial, operator })
  const server = new ComfiMcpServer(client)
  const run = (args: Record<string, string>) => server.callTool('comfi_prepare_action_link', { poolAddress: SAMPLE_POOL_ADDRESS, ...args })
  const vote = { action: 'vote_closure', voteChoice: 'no', sequence: '3' }
  assert.match(JSON.stringify(await run(vote)), /sequence=3&choice=no/)
  await assert.rejects(run({ ...vote, sequence: '2' }), { message: 'Closure ballot action is unavailable.' })
  operator.chainTime = '100'
  await assert.rejects(run(vote), { message: 'Closure ballot action is unavailable.' })
  assert.match(JSON.stringify(await run({ action: 'finalize_closure_ballot', sequence: '3' })), /sequence=3/)
  const recover = { action: 'recover_closure', transition: '8' }
  await assert.rejects(run(recover), { message: 'Closure recovery is not due at this transition.' })
  operator.closure.recoveryDue = true
  assert.match(JSON.stringify(await run(recover)), /transition=8/)
})

test('closure VTC projects completed intervals and rejects inconsistent totals', () => {
  const t = { fundedYes: 1, fundedNo: 0, contributorYes: 0, contributorNo: 2,
    available: 5n, yes: 0n, no: 1n, start: 10n, deadline: 30n, duration: 10n }
  const roster = { funded: 3, contributors: 4 }
  assert.deepEqual(closureVotes(t, roster, 100n), { denominator: 11n, yes: 2n, no: 1n, objectionsRequired: 2n })
  assert.equal(closureVotes(t, { ...roster, funded: 0 }, 20n).no, 3n)
  assert.throws(() => closureVotes(t, roster, 9n), /Invalid closure interval/)
  assert.throws(() => closureVotes({ ...t, no: 7n }, roster, 10n), /Invalid closure totals/)
})
