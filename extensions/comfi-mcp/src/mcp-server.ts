import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import {
  SUPPORTED_ACTION_TYPES,
  prepareActionLink,
  type ComfiActionType,
  type ComfiRpcClient,
} from './comfi-client.js'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_NAME = 'comfi-mcp'
export const MCP_SERVER_VERSION = '0.1.0'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const COMFI_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'comfi_get_network_status',
    description: 'Check Solana RPC connectivity, current slot, block time, and whether the ComFi program is deployed.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'comfi_list_pools',
    description: 'List all on-chain ComFi community finance pools on the configured Solana network with balances, quorum health, and cycle state.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'comfi_get_pool_governance',
    description: 'Fetch full governance state for a ComFi pool including committed and staged state, proposal terms, closure vote and recovery deadline, accepted liabilities, rebates and member records.',
    inputSchema: {
      type: 'object',
      properties: {
        poolAddress: {
          type: 'string',
          description: 'Base58 Solana public key of the ComFi pool account.',
        },
      },
      required: ['poolAddress'],
      additionalProperties: false,
    },
  },
  {
    name: 'comfi_get_member_status',
    description: 'Inspect a specific wallet address membership, funded streak, voting eligibility, and claimable surplus/escrow in a pool.',
    inputSchema: {
      type: 'object',
      properties: {
        poolAddress: {
          type: 'string',
          description: 'Base58 Solana public key of the ComFi pool account.',
        },
        walletAddress: {
          type: 'string',
          description: 'Base58 Solana public key of the member wallet.',
        },
      },
      required: ['poolAddress', 'walletAddress'],
      additionalProperties: false,
    },
  },
  {
    name: 'comfi_prepare_action_link',
    description: 'Open ComFi to review a governance or treasury action. roll_cycle opens status only. Approved withdrawals cannot be manually executed. Never accesses private keys.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...SUPPORTED_ACTION_TYPES],
          description: 'Action to prepare for user wallet signing in the ComFi web app.',
        },
        poolAddress: {
          type: 'string',
          description: 'Base58 Solana public key of the ComFi pool.',
        },
        proposalId: {
          type: 'integer',
          minimum: 0,
          description: 'Proposal ID (required for vote, finalize_proposal, and execute_proposal).',
        },
        sequence: { type: 'string', description: 'Decimal u64 ballot sequence for opening, voting or finalization.' },
        index: { type: 'string', description: 'Decimal u64 accepted liability index for settle_withdrawal.' },
        transition: { type: 'string', description: 'Decimal u64 control transition for recovery or earned rebate transition for collection.' },
        voteChoice: {
          type: 'string',
          enum: ['yes', 'no'],
          description: 'Vote direction (required for vote and vote_closure).',
        },
        walletAddress: {
          type: 'string',
          description: 'Optional expected signer wallet public key.',
        },
      },
      required: ['action', 'poolAddress'],
      additionalProperties: false,
    },
  },
]

export const COMFI_MCP_RESOURCES = [
  {
    uri: 'comfi://config',
    name: 'ComFi MCP Configuration',
    description: 'Active Solana RPC URL, ComFi Program ID, and ComFi Web App URL.',
    mimeType: 'application/json',
  },
  {
    uri: 'comfi://pools',
    name: 'ComFi On-Chain Pools',
    description: 'Live snapshot of all ComFi pools on the configured Solana cluster.',
    mimeType: 'application/json',
  },
] as const

export const COMFI_MCP_PROMPTS = [
  {
    name: 'audit-pool-governance',
    description: 'Audit a ComFi pool for quorum risk, overdue cycles, and executable proposals.',
    arguments: [
      {
        name: 'poolAddress',
        description: 'Base58 public key of the ComFi pool to audit.',
        required: true,
      },
    ],
  },
  {
    name: 'review-proposal',
    description: 'Review an open ComFi governance proposal and prepare a browser signing link if requested.',
    arguments: [
      {
        name: 'poolAddress',
        description: 'Base58 public key of the ComFi pool.',
        required: true,
      },
      {
        name: 'proposalId',
        description: 'Numeric ID of the proposal.',
        required: true,
      },
    ],
  },
] as const

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Invalid or missing string argument '${key}'.`)
  }
  return val.trim()
}

export class ComfiMcpServer {
  private readonly client: ComfiRpcClient

  constructor(client: ComfiRpcClient) {
    if (!client) {
      throw new Error('ComfiMcpServer requires a valid ComfiRpcClient instance.')
    }
    this.client = client
  }

  async callTool(name: string, rawArgs: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; structuredContent: unknown }> {
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('Tool name must be a non-empty string.')
    }
    const args = (rawArgs ?? {}) as Record<string, unknown>
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('Tool arguments must be a JSON object.')
    }

    let result: unknown
    switch (name) {
      case 'comfi_get_network_status':
        result = await this.client.getNetworkStatus()
        break
      case 'comfi_list_pools':
        result = await this.client.listPools()
        break
      case 'comfi_get_pool_governance':
        result = await this.client.getPoolGovernance(requireStringArg(args, 'poolAddress'))
        break
      case 'comfi_get_member_status':
        result = await this.client.getMemberStatus(
          requireStringArg(args, 'poolAddress'),
          requireStringArg(args, 'walletAddress')
        )
        break
      case 'comfi_prepare_action_link': {
        const action = requireStringArg(args, 'action') as ComfiActionType
        const poolAddress = requireStringArg(args, 'poolAddress')
        if (args.proposalId !== undefined && (typeof args.proposalId !== 'number' || !Number.isSafeInteger(args.proposalId) || args.proposalId < 0)) {
          throw new Error('Expected a non-negative integer proposalId.')
        }
        const proposalId = args.proposalId
        const voteChoice = args.voteChoice !== undefined ? (String(args.voteChoice) as 'yes' | 'no') : undefined
        const walletAddress = args.walletAddress !== undefined ? requireStringArg(args, 'walletAddress') : undefined
        const snapshot = action === 'roll_cycle' ? null : await this.client.getPoolGovernance(poolAddress)
        const proposal = snapshot?.proposals.find(p => p.id === String(proposalId))
        const operator = snapshot?.operator
        const metrics = snapshot?.pool.metrics
        const { control, ballot, closure } = operator ?? {}
        const now = BigInt(operator?.chainTime ?? 0)
        const input = {
          action, poolAddress, proposalId, voteChoice, walletAddress,
          ...Object.fromEntries(['index', 'transition', 'sequence'].filter(k => args[k] !== undefined)
            .map(k => [k, requireStringArg(args, k)])),
        }
        const link = prepareActionLink(this.client.getConfig().appUrl, input, proposal)
        const closed = metrics?.isClosing || control?.owner === 'Closure'
        if (['vote', 'finalize_proposal', 'execute_proposal', 'leave_pool'].includes(action)) {
          if (closed || closure?.won) throw new Error('Closure supersedes ordinary pool actions.')
          if (proposal?.kind !== 'ClosePool' && (snapshot?.progress?.active || metrics?.scanningWithdrawals ||
              metrics?.rolloverCursor || control?.owner === 'Rollover')) throw new Error('Finish rollover before ordinary pool actions.')
          if (action === 'execute_proposal' && proposal && snapshot && proposal.kind !== 'ClosePool' &&
              (metrics?.isLocked || BigInt(snapshot.pool.currentCycle) < BigInt(proposal.executableCycle) ||
               now < BigInt(proposal.executableAfter))) throw new Error('Proposal execution is not due.')
          if ((action === 'vote' || action === 'finalize_proposal') && (!proposal || !['Queued', 'Open'].includes(proposal.state))) {
            throw new Error('Proposal is not pending.')
          }
        }
        if (action === 'claim_closure_refund' && (!closed || !control || now < BigInt(control.noticeEnd))) {
          throw new Error('Closure refund is not due.')
        }
        if (action === 'open_closure_ballot' && (!control || closed || closure?.won ||
            String(BigInt(control.ballotSequence) + 1n) !== args.sequence || (control.ballotSequence !== '0' && ballot?.result !== 'Lost'))) {
          throw new Error('Cannot open this closure ballot.')
        }
        if (action === 'vote_closure' || action === 'finalize_closure_ballot') {
          if (!ballot || ballot.sequence !== args.sequence || ballot.result !== 'Voting' ||
              (action === 'vote_closure' ? closed || now < BigInt(ballot.openedAt) || now >= BigInt(ballot.deadline) ||
                operator?.votes.some(v => v.wallet === walletAddress) : now < BigInt(ballot.deadline))) {
            throw new Error('Closure ballot action is unavailable.')
          }
        }
        if (action === 'recover_closure' && (closed || !closure?.recoveryDue || control?.transition !== args.transition)) {
          throw new Error('Closure recovery is not due at this transition.')
        }
        if (action === 'settle_withdrawal' && !operator?.liabilities.some(l => l.index === args.index && !l.paid &&
            snapshot?.withdrawals?.some(w => w.address === l.request && w.liabilityIndex === l.index && w.effectiveStatus === 'Outstanding'))) {
          throw new Error('No accepted unpaid withdrawal at this index.')
        }
        if (action === 'collect_rebate' && !operator?.rebates.some(r => r.transition === args.transition && !r.paid &&
            control && snapshot && BigInt(r.amount) > 0n && BigInt(control.rebateReserve) >= BigInt(r.amount) &&
            BigInt(r.cycle) < BigInt(snapshot.pool.currentCycle))) {
          throw new Error('No unpaid earned rebate at this transition.')
        }
        result = link
        break
      }
      default:
        throw new Error(`Unknown MCP tool: '${name}'.`)
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
      structuredContent: result,
    }
  }

  async handleJsonRpc(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: request?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      }
    }

    const id = request.id ?? null
    const isNotification = request.id === undefined

    if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
      return null
    }

    const params = (request.params ?? {}) as Record<string, unknown>

    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
        },
      }
    }

    if (request.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (request.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: COMFI_MCP_TOOLS } }
    }

    if (request.method === 'tools/call') {
      const toolName = params.name
      if (typeof toolName !== 'string' || !toolName.trim()) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires a non-empty string params.name.' },
        }
      }
      const toolResult = await this.callTool(toolName, params.arguments)
      return { jsonrpc: '2.0', id, result: toolResult }
    }

    if (request.method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: COMFI_MCP_RESOURCES } }
    }

    if (request.method === 'resources/read') {
      const uri = params.uri
      if (uri === 'comfi://config') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(this.client.getConfig(), null, 2),
              },
            ],
          },
        }
      }
      if (uri === 'comfi://pools') {
        const pools = await this.client.listPools()
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(pools, null, 2),
              },
            ],
          },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown resource URI: '${String(uri)}'.` },
      }
    }

    if (request.method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: COMFI_MCP_PROMPTS } }
    }

    if (request.method === 'prompts/get') {
      const promptName = params.name
      const promptArgs = (params.arguments ?? {}) as Record<string, unknown>
      if (promptName === 'audit-pool-governance') {
        const poolAddress = requireStringArg(promptArgs, 'poolAddress')
        return {
          jsonrpc: '2.0',
          id,
          result: {
            description: 'Audit a ComFi pool for quorum health, overdue cycles, and executable proposals.',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Call comfi_get_pool_governance for poolAddress "${poolAddress}". Summarize quorum health, whether the cycle is overdue, open votes, withdrawal outcomes and rollover progress. Distinguish committed state from staged work. Report pinned vote terms, the closure queue, recovery deadline, outstanding accepted payments and earned unpaid rebates. Budget acceptance happens at rollover. Any wallet can settle accepted liabilities after closure. Prepare browser review links with comfi_prepare_action_link for any recommended actions.`,
                },
              },
            ],
          },
        }
      }
      if (promptName === 'review-proposal') {
        const poolAddress = requireStringArg(promptArgs, 'poolAddress')
        const proposalId = requireStringArg(promptArgs, 'proposalId')
        return {
          jsonrpc: '2.0',
          id,
          result: {
            description: 'Review a specific ComFi proposal.',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Call comfi_get_pool_governance for poolAddress "${poolAddress}" and inspect proposal #${proposalId}. Explain the action, current vote tally, threshold, and eligibility. Do not submit transactions; offer a comfi_prepare_action_link signing URL instead.`,
                },
              },
            ],
          },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown prompt: '${String(promptName)}'.` },
      }
    }

    if (isNotification) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: '${request.method}'.` },
    }
  }
}

export function startStdioServer(server: ComfiMcpServer): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    void (async () => {
      let parsed: JsonRpcRequest
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest
      } catch (err) {
        const resp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        }
        process.stdout.write(`${JSON.stringify(resp)}\n`)
        return
      }
      try {
        const response = await server.handleJsonRpc(parsed)
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`)
        }
      } catch (err) {
        const resp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: parsed.id ?? null,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }
        process.stdout.write(`${JSON.stringify(resp)}\n`)
      }
    })()
  })
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('access-control-allow-headers', 'content-type, authorization')
  res.end(JSON.stringify(body))
}

export function createLocalHttpServer(server: ComfiMcpServer): Server {
  return createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.setHeader('access-control-allow-origin', '*')
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
      res.setHeader('access-control-allow-headers', 'content-type, authorization')
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/health') {
      writeJson(res, 200, {
        status: 'ok',
        server: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
        protocolVersion: MCP_PROTOCOL_VERSION,
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/tools') {
      writeJson(res, 200, { tools: COMFI_MCP_TOOLS })
      return
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
      void (async () => {
        try {
          const raw = await readRequestBody(req)
          const parsed = JSON.parse(raw) as JsonRpcRequest
          const response = await server.handleJsonRpc(parsed)
          if (response === null) {
            res.statusCode = 202
            res.end()
            return
          }
          writeJson(res, 200, response)
        } catch (err) {
          writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          })
        }
      })()
      return
    }

    if (req.method === 'POST' && url.pathname.startsWith('/tools/')) {
      const toolName = decodeURIComponent(url.pathname.slice('/tools/'.length))
      void (async () => {
        try {
          const raw = await readRequestBody(req)
          const args = raw.trim() ? JSON.parse(raw) : {}
          const result = await server.callTool(toolName, args)
          writeJson(res, 200, result)
        } catch (err) {
          writeJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
        }
      })()
      return
    }

    writeJson(res, 404, { error: `Not found: ${req.method} ${url.pathname}` })
  })
}
