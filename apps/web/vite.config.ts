import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { defineConfig, loadEnv, type HtmlTagDescriptor, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { automationDraftPath, createAutomationAuthoringMiddleware } from './server/automation-authoring.mjs'
import { createInvitationRelay, invitationPath } from './server/invitation-relay.mjs'
import { Connection, PublicKey } from '@solana/web3.js'

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function mockWalletPoolApi(rpcUrl: string, programIdStr: string): Plugin {
  const programId = new PublicKey(programIdStr)
  return {
    name: 'comfi-mock-wallet-pool-api',
    configureServer(server) {
      const run = (path: string, operation: 'initialize' | 'next' | 'fund-wallet') => server.middlewares.use(path, (request, response, next) => {
        if (request.method !== 'POST') return next()
        let body = ''
        request.on('data', (chunk) => { body += chunk })
        request.on('end', () => {
          void (async () => {
            response.setHeader('content-type', 'application/json')
            try {
              const program = await new Connection(rpcUrl, 'confirmed').getAccountInfo(programId)
              if (!program?.executable) {
                response.statusCode = 412
                return response.end(JSON.stringify({ error: 'ComFi is not deployed to this localnet. Run the localnet deployment command, then retry initialization.' }))
              }
              const envOverrides: Record<string, string> = {}
              if (body && body.trim().startsWith('{')) {
                const params = JSON.parse(body)
                if (params.memberCap) envOverrides.COMFI_MEMBER_CAP = String(params.memberCap)
                if (params.memberObligationAmount) envOverrides.COMFI_MEMBER_OBLIGATION = String(params.memberObligationAmount)
                if (params.minimumDeposit) envOverrides.COMFI_MIN_DEPOSIT = String(params.minimumDeposit)
                if (params.cycleDurationSeconds) envOverrides.COMFI_CYCLE_DURATION = String(params.cycleDurationSeconds)
                if (params.voteThresholdBps || params.voteThreshold) envOverrides.COMFI_VOTE_THRESHOLD = String(params.voteThresholdBps ?? params.voteThreshold)
                if (params.executionMode) envOverrides.COMFI_EXEC_MODE = String(params.executionMode)
              }
              const args = [resolve(workspaceRoot, 'scripts/create-test-pool.mjs')]
              if (operation === 'fund-wallet') {
                const params = JSON.parse(body)
                const address = new PublicKey(params.walletAddress).toBase58()
                if (typeof params.amount !== 'number' || !Number.isFinite(params.amount) || params.amount <= 0 || params.amount > 10000 || !/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(String(params.amount))) throw new Error('Invalid localnet faucet amount.')
                args.push(`--wallet-address=${address}`, `--usdc-amount=${params.amount}`)
              }
              const child = spawn(process.execPath, args, {
                cwd: workspaceRoot,
                env: { ...process.env, COMFI_LOCALNET_RPC: rpcUrl, COMFI_POOL_MODE: operation, ...envOverrides },
              })
              let output = ''
              let error = ''
              child.stdout.on('data', (chunk) => { output += chunk })
              child.stderr.on('data', (chunk) => { error += chunk })
              child.on('close', (code) => {
                if (code !== 0) {
                  response.statusCode = 422
                  const message = error.includes('has not been initialized')
                    ? 'Initialize the localnet deployer before creating a pool.'
                    : `Localnet ${operation} failed. Check the Vite terminal for details.`
                  return response.end(JSON.stringify({ error: message }))
                }
                response.end(output)
              })
            } catch {
              response.statusCode = 503
              response.end(JSON.stringify({ error: `Cannot reach localnet at ${rpcUrl}. Start the validator and deploy ComFi first.` }))
            }
          })()
        })
      })
      run('/__comfi/mock-wallet/fund-wallet', 'fund-wallet')
      run('/__comfi/mock-wallet/initialize', 'initialize')
      run('/__comfi/mock-wallet/create-pool', 'next')
      server.middlewares.use('/__comfi/mock-wallet/pools', (request, response, next) => {
        if (request.method !== 'GET') return next()
        void (async () => {
          response.setHeader('content-type', 'application/json')
          try {
            const connection = new Connection(rpcUrl, 'confirmed')
            const program = await connection.getAccountInfo(programId)
            if (!program?.executable) {
              response.statusCode = 412
              return response.end(JSON.stringify({ error: 'ComFi is not deployed to this localnet.', pools: [] }))
            }
            const accounts = await connection.getProgramAccounts(programId, {
              filters: [{ memcmp: { offset: 0, bytes: 'hQrXeCntzbV' } }],
            })
            const pools = await Promise.all(
              accounts.map(async (acc) => {
                const data = acc.account.data
                const vault = new PublicKey(data.subarray(80, 112))
                const bal = await connection.getTokenAccountBalance(vault)
                // Send the original account bytes; use the same Borsh decoder as direct RPC.
                return {
                  address: acc.pubkey.toBase58(),
                  data: data.toString('base64'),
                  vaultBalanceAtomic: bal.value.amount,
                }
              })
            )
            response.end(JSON.stringify({ pools }))
          } catch {
            response.statusCode = 503
            response.end(JSON.stringify({ error: `Cannot reach localnet at ${rpcUrl}.`, pools: [] }))
          }
        })()
      })
    },
  }
}

interface ViteExtensionFile {
  path: string
  sha256: string
  githubUrl: string
}

interface ViteExtensionsManifest {
  repositoryUrl: string
  branch: string
  gitCommit: string
  manifestGithubUrl: string
  manifestSha256: string
  mcpServer: {
    name: string
    version: string
    githubUrl: string
    sha256: string
    files: ViteExtensionFile[]
  }
  bridges: Array<{
    id: string
    name: string
    githubUrl: string
    sha256: string
    files: ViteExtensionFile[]
  }>
}

function comfiVerificationMetadataPlugin(): Plugin {
  const manifestPath = resolve(workspaceRoot, 'extensions/manifest.json')
  return {
    name: 'comfi-verification-metadata',
    transformIndexHtml() {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ViteExtensionsManifest
      const tags: HtmlTagDescriptor[] = [
        { tag: 'meta', attrs: { name: 'comfi:git-branch', content: manifest.branch }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'comfi:git-commit', content: manifest.gitCommit }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'comfi:extensions-manifest-sha256', content: manifest.manifestSha256 }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'comfi:mcp-server-sha256', content: manifest.mcpServer.sha256 }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'comfi:mcp-server-github', content: manifest.mcpServer.githubUrl }, injectTo: 'head' },
      ]

      for (const bridge of manifest.bridges) {
        tags.push(
          { tag: 'meta', attrs: { name: `comfi:bridge:${bridge.id}:sha256`, content: bridge.sha256 }, injectTo: 'head' },
          { tag: 'meta', attrs: { name: `comfi:bridge:${bridge.id}:github`, content: bridge.githubUrl }, injectTo: 'head' }
        )
      }

      const jsonLd = {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'ComFi',
        codeRepository: manifest.repositoryUrl,
        softwareVersion: manifest.mcpServer.version,
        identifier: {
          '@type': 'PropertyValue',
          name: 'extensions-manifest-sha256',
          value: manifest.manifestSha256,
        },
        additionalProperty: [
          { '@type': 'PropertyValue', name: 'gitCommit', value: manifest.gitCommit },
          { '@type': 'PropertyValue', name: 'gitBranch', value: manifest.branch },
          { '@type': 'PropertyValue', name: 'manifestGithubUrl', value: manifest.manifestGithubUrl },
        ],
        hasPart: [
          {
            '@type': 'SoftwareSourceCode',
            name: manifest.mcpServer.name,
            codeRepository: manifest.mcpServer.githubUrl,
            identifier: `sha256:${manifest.mcpServer.sha256}`,
            hasPart: manifest.mcpServer.files.map(f => ({
              '@type': 'CreativeWork',
              name: f.path,
              url: f.githubUrl,
              identifier: `sha256:${f.sha256}`,
            })),
          },
          ...manifest.bridges.map(bridge => ({
            '@type': 'SoftwareSourceCode',
            name: bridge.name,
            codeRepository: bridge.githubUrl,
            identifier: `sha256:${bridge.sha256}`,
            hasPart: bridge.files.map(f => ({
              '@type': 'CreativeWork',
              name: f.path,
              url: f.githubUrl,
              identifier: `sha256:${f.sha256}`,
            })),
          })),
        ],
      }

      tags.push({
        tag: 'script',
        attrs: {
          type: 'application/ld+json',
          id: 'comfi-verification-metadata',
        },
        children: JSON.stringify(jsonLd),
        injectTo: 'head',
      })

      return tags
    },
  }
}

function invitationRelay(filename: string): Plugin {
  const setup: NonNullable<Plugin['configureServer']> = server => {
    const relay = createInvitationRelay(filename)
    server.middlewares.use(invitationPath, (request, response) => void relay.handle(request, response))
    server.httpServer?.once('close', relay.close)
  }
  return {
    name: 'comfi-invitation-relay',
    configureServer: setup,
    configurePreviewServer: server => {
      const relay = createInvitationRelay(filename)
      server.middlewares.use(invitationPath, (request, response) => void relay.handle(request, response))
      server.httpServer.once('close', relay.close)
    },
  }
}

function automationAuthoring(apiKey: string | undefined, model: string | undefined): Plugin {
  const setup: NonNullable<Plugin['configureServer']> = server => {
    server.middlewares.use(automationDraftPath, createAutomationAuthoringMiddleware({ apiKey, model }))
  }
  return {
    name: 'comfi-automation-authoring',
    configureServer: setup,
    configurePreviewServer: server => {
      server.middlewares.use(automationDraftPath, createAutomationAuthoringMiddleware({ apiKey, model }))
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, workspaceRoot, '')
  const rpcUrl = env.VITE_SOLANA_RPC || env.COMFI_LOCALNET_RPC
  if (!rpcUrl) {
    throw new Error('Missing required environment variable: VITE_SOLANA_RPC (or COMFI_LOCALNET_RPC)')
  }
  const programId = env.VITE_PROGRAM_ID
  if (!programId) {
    throw new Error('Missing required environment variable: VITE_PROGRAM_ID')
  }
  return {
    envDir: workspaceRoot,
    resolve: {
      alias: {
        buffer: 'buffer/',
      },
    },
    define: {
      global: 'globalThis',
    },
    plugins: [react(), automationAuthoring(env.COMFI_OPENAI_API_KEY, env.COMFI_OPENAI_MODEL || undefined), invitationRelay(env.COMFI_INVITATION_DB || resolve(workspaceRoot, '.localnet/comfi-invitations.sqlite')), comfiVerificationMetadataPlugin(), mockWalletPoolApi(rpcUrl, programId)],
  }
})
