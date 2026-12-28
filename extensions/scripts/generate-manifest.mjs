#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../..')

const REPOSITORY_URL = 'https://github.com/siddtheshah/comfi'
const RAW_BASE_URL = 'https://raw.githubusercontent.com/siddtheshah/comfi'
const DEFAULT_BRANCH = 'next-release'

function getGitRef() {
  const commit = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim() || DEFAULT_BRANCH
  return { commit, branch }
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizeLf(content) {
  return content.replace(/\r\n/g, '\n')
}

function hashFile(relPath, branch) {
  const absPath = resolve(repoRoot, relPath)
  const raw = normalizeLf(readFileSync(absPath, 'utf8'))
  const sha256 = sha256Text(raw)
  return {
    path: relPath,
    sha256,
    bytes: Buffer.byteLength(raw, 'utf8'),
    githubUrl: `${REPOSITORY_URL}/blob/${branch}/${relPath}`,
    rawGithubUrl: `${RAW_BASE_URL}/${branch}/${relPath}`,
    content: raw,
  }
}

function aggregateSha256(files) {
  const summary = files.map(f => `${f.sha256}  ${f.path}`).join('\n')
  return sha256Text(summary)
}

const MCP_SERVER_FILES = [
  'extensions/comfi-mcp/package.json',
  'extensions/comfi-mcp/tsconfig.json',
  'extensions/comfi-mcp/src/comfi-client.ts',
  'extensions/comfi-mcp/src/rollover.ts',
  'extensions/comfi-mcp/src/mcp-server.ts',
  'extensions/comfi-mcp/src/cli.ts',
]

const BRIDGE_DEFINITIONS = [
  {
    id: 'antigravity',
    provider: 'Antigravity',
    name: 'Antigravity MCP Plugin & Skill',
    transport: 'stdio',
    description: 'Connect Antigravity to your local ComFi MCP server with a ready-to-load plugin manifest and pool assistant skill.',
    installSteps: [
      'Build the local MCP server: npm run build --workspace=@comfi/mcp-server',
      'Copy mcp-config.json into your Antigravity MCP settings (or load extensions/bridges/antigravity/plugin.json).',
      'Ask Antigravity to list your ComFi pools or audit governance.',
    ],
    files: [
      'extensions/bridges/antigravity/mcp-config.json',
      'extensions/bridges/antigravity/plugin.json',
      'extensions/bridges/antigravity/skills/comfi-pool-assistant/SKILL.md',
    ],
  },
  {
    id: 'claude',
    provider: 'Claude',
    name: 'Claude Desktop & Claude Code Bridge',
    transport: 'stdio',
    description: 'Use your Claude Pro/Max subscription with ComFi via Claude Desktop MCP config or a one-line Claude Code installer.',
    installSteps: [
      'Build the local MCP server: npm run build --workspace=@comfi/mcp-server',
      'For Claude Code: run install-claude-code.sh (macOS/Linux) or install-claude-code.ps1 (Windows).',
      'For Claude Desktop: merge claude_desktop_config.json into your Claude Desktop config file and restart Claude.',
    ],
    files: [
      'extensions/bridges/claude/claude_desktop_config.json',
      'extensions/bridges/claude/install-claude-code.sh',
      'extensions/bridges/claude/install-claude-code.ps1',
    ],
  },
  {
    id: 'chatgpt',
    provider: 'ChatGPT',
    name: 'ChatGPT Local HTTP MCP & Actions Bridge',
    transport: 'streamable-http',
    description: 'Connect ChatGPT Developer Mode (Streamable HTTP MCP) or Custom GPT Actions to your locally running ComFi MCP HTTP server.',
    installSteps: [
      'Start the local HTTP bridge: npm run start:http --workspace=@comfi/mcp-server',
      'Connect http://127.0.0.1:3847/mcp in ChatGPT Developer Mode (or expose it via an HTTPS tunnel if required by ChatGPT web).',
      'Alternatively, import openapi-actions.json into a Custom GPT Action.',
    ],
    files: [
      'extensions/bridges/chatgpt/mcp-local-http.json',
      'extensions/bridges/chatgpt/openapi-actions.json',
    ],
  },
  {
    id: 'cursor',
    provider: 'Cursor',
    name: 'Cursor MCP Config',
    transport: 'stdio',
    description: 'Drop-in .cursor/mcp.json configuration for interfacing Cursor agents with your local ComFi MCP server.',
    installSteps: [
      'Build the local MCP server: npm run build --workspace=@comfi/mcp-server',
      'Save mcp.json as .cursor/mcp.json in your workspace (or global Cursor MCP config).',
      'Reload Cursor MCP tools and prompt Cursor about your ComFi pools.',
    ],
    files: ['extensions/bridges/cursor/mcp.json'],
  },
  {
    id: 'codex',
    provider: 'Codex',
    name: 'OpenAI Codex CLI MCP Config',
    transport: 'stdio',
    description: 'Add the [mcp_servers.comfi] block to ~/.codex/config.toml to connect Codex CLI to ComFi.',
    installSteps: [
      'Build the local MCP server: npm run build --workspace=@comfi/mcp-server',
      'Append config.toml to ~/.codex/config.toml.',
      'Run codex and ask it to query ComFi pool governance.',
    ],
    files: ['extensions/bridges/codex/config.toml'],
  },
  {
    id: 'chrome-webmcp',
    provider: 'Chrome / WebMCP',
    name: 'Chrome WebMCP Browser Extension Bridge',
    transport: 'streamable-http',
    description: 'Unpacked Manifest V3 extension that registers ComFi local MCP tools on document.modelContext for browser-native AI agents.',
    installSteps: [
      'Start the local HTTP bridge: npm run start:http --workspace=@comfi/mcp-server',
      'Open chrome://extensions, enable Developer Mode, and click Load Unpacked -> extensions/bridges/chrome-webmcp.',
      'Open the ComFi web app; WebMCP-compatible browser agents will automatically discover ComFi tools.',
    ],
    files: [
      'extensions/bridges/chrome-webmcp/manifest.json',
      'extensions/bridges/chrome-webmcp/content.js',
    ],
  },
]

export function buildManifest() {
  const { commit, branch } = getGitRef()
  const mcpFiles = MCP_SERVER_FILES.map(p => hashFile(p, branch))
  const mcpServer = {
    name: '@comfi/mcp-server',
    version: '0.1.0',
    path: 'extensions/comfi-mcp',
    githubUrl: `${REPOSITORY_URL}/tree/${branch}/extensions/comfi-mcp`,
    sha256: aggregateSha256(mcpFiles),
    files: mcpFiles,
  }

  const bridges = BRIDGE_DEFINITIONS.map(def => {
    const files = def.files.map(p => hashFile(p, branch))
    return {
      id: def.id,
      provider: def.provider,
      name: def.name,
      transport: def.transport,
      description: def.description,
      githubUrl: `${REPOSITORY_URL}/tree/${branch}/extensions/bridges/${def.id}`,
      sha256: aggregateSha256(files),
      installSteps: def.installSteps,
      files,
    }
  })

  const payloadWithoutSelfHash = {
    schemaVersion: 1,
    repositoryUrl: REPOSITORY_URL,
    branch,
    gitCommit: commit,
    manifestGithubUrl: `${REPOSITORY_URL}/blob/${branch}/extensions/manifest.json`,
    mcpServer,
    bridges,
  }

  const manifestSha256 = sha256Text(JSON.stringify(payloadWithoutSelfHash, null, 2))
  return {
    ...payloadWithoutSelfHash,
    manifestSha256,
  }
}

const manifest = buildManifest()
const json = `${JSON.stringify(manifest, null, 2)}\n`

const outExtensionPath = resolve(repoRoot, 'extensions/manifest.json')
const outWebPath = resolve(repoRoot, 'apps/web/src/generated/extensions-manifest.json')

mkdirSync(dirname(outExtensionPath), { recursive: true })
mkdirSync(dirname(outWebPath), { recursive: true })
writeFileSync(outExtensionPath, json, 'utf8')
writeFileSync(outWebPath, json, 'utf8')

process.stdout.write(`Generated extensions manifest (sha256: ${manifest.manifestSha256})\n`)
