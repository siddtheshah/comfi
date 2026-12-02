#!/usr/bin/env node
import { createSolanaComfiClient } from './comfi-client.js'
import { ComfiMcpServer, createLocalHttpServer, startStdioServer } from './mcp-server.js'

const DEFAULT_RPC = 'http://127.0.0.1:8899'
const DEFAULT_PROGRAM_ID = '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP'
const DEFAULT_APP_URL = 'http://127.0.0.1:5173'
const DEFAULT_HTTP_PORT = 3847

function parseArgs(argv: string[]) {
  let mode: 'stdio' | 'http' = 'stdio'
  let port = Number(process.env.COMFI_MCP_PORT ?? DEFAULT_HTTP_PORT)
  let rpcUrl = process.env.COMFI_RPC_URL ?? process.env.VITE_SOLANA_RPC ?? DEFAULT_RPC
  let programId = process.env.COMFI_PROGRAM_ID ?? process.env.VITE_PROGRAM_ID ?? DEFAULT_PROGRAM_ID
  let appUrl = process.env.COMFI_APP_URL ?? DEFAULT_APP_URL

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--http') {
      mode = 'http'
    } else if (arg === '--stdio') {
      mode = 'stdio'
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i])
    } else if (arg === '--rpc' && argv[i + 1]) {
      rpcUrl = argv[++i]
    } else if (arg === '--program-id' && argv[i + 1]) {
      programId = argv[++i]
    } else if (arg === '--app-url' && argv[i + 1]) {
      appUrl = argv[++i]
    } else if (arg === '--help' || arg === '-h') {
      process.stderr.write(
        [
          'Usage: comfi-mcp [--stdio | --http] [--port 3847] [--rpc <url>] [--program-id <pubkey>] [--app-url <url>]',
          '',
          'Environment variables:',
          '  COMFI_RPC_URL / VITE_SOLANA_RPC   Solana RPC endpoint (default: http://127.0.0.1:8899)',
          '  COMFI_PROGRAM_ID / VITE_PROGRAM_ID ComFi Anchor program ID',
          '  COMFI_APP_URL                     ComFi web app base URL for signing deep-links',
          '  COMFI_MCP_PORT                    Local HTTP bridge port when --http is enabled (default: 3847)',
          '',
        ].join('\n')
      )
      process.exit(0)
    } else {
      throw new Error(`Unrecognized CLI argument: '${arg}'. Run with --help for usage.`)
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: '${String(port)}'. Expected integer between 1 and 65535.`)
  }

  return { mode, port, rpcUrl, programId, appUrl }
}

const opts = parseArgs(process.argv.slice(2))
const client = createSolanaComfiClient({
  rpcUrl: opts.rpcUrl,
  programId: opts.programId,
  appUrl: opts.appUrl,
})
const server = new ComfiMcpServer(client)

if (opts.mode === 'http') {
  const httpServer = createLocalHttpServer(server)
  httpServer.listen(opts.port, '127.0.0.1', () => {
    process.stderr.write(`ComFi MCP HTTP bridge listening on http://127.0.0.1:${opts.port}/mcp\n`)
  })
} else {
  startStdioServer(server)
}
