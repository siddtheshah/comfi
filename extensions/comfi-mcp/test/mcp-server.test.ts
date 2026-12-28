import test from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { PublicKey } from '@solana/web3.js'
import {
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
  const data = Buffer.alloc(665)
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
    { message: 'Invalid pool account data length: 649 bytes (expected 665).' })
})

test('configuration rebates precede vote counts and require both complete amounts', () => {
  const data = Buffer.alloc(200)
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
      { message: 'Truncated governance account.' })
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
  assert.equal(prepareActionLink(base, args, { ...record, kind: 'SetSpenderLimit' }).requiresWalletSignature, true)
  assert.equal(prepareActionLink(base, { ...args, action: 'roll_cycle' }).requiresWalletSignature, false)
  const client = createMockClient()
  const server = new ComfiMcpServer(client)
  await assert.rejects(server.callTool('comfi_prepare_action_link', { ...args, proposalId: null }), /non-negative integer/)
  await assert.rejects(server.callTool('comfi_prepare_action_link', args), /matching on-chain proposal/)
  const get = client.getPoolGovernance.bind(client)
  client.getPoolGovernance = async address => ({
    ...await get(address),
    proposals: [{ ...record, address: SAMPLE_WALLET, proposer: SAMPLE_WALLET, actionDetails: {}, yesVotes: 3,
      noVotes: 0, votingCycle: '0', deadlineCycle: '1', executableCycle: '2', deadline: '0', executableAfter: '0',
      executionMode: 'on_deadline', voteThresholdBps: 5001, targetIsVoter: false }],
  })
  await assert.rejects(server.callTool('comfi_prepare_action_link', args), /only at rollover/)
})
