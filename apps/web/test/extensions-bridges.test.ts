import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EXTENSIONS_MANIFEST,
  buildVerificationJsonLd,
  buildVerificationMetadataTags,
  renderBridgeTemplate,
} from '../src/extensions-bridges.ts'

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

function sha256Lf(filePath: string): string {
  const raw = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

test('embedded extensions manifest matches canonical extensions/manifest.json and on-disk SHA-256 checksums', () => {
  const canonicalRaw = readFileSync(resolve(repoRoot, 'extensions/manifest.json'), 'utf8')
  const embeddedRaw = readFileSync(resolve(repoRoot, 'apps/web/src/generated/extensions-manifest.json'), 'utf8')
  assert.equal(embeddedRaw, canonicalRaw)

  assert.equal(EXTENSIONS_MANIFEST.repositoryUrl, 'https://github.com/siddtheshah/comfi')
  assert.ok(/^[0-9a-f]{64}$/.test(EXTENSIONS_MANIFEST.manifestSha256))
  assert.ok(EXTENSIONS_MANIFEST.bridges.length >= 6)

  const allFiles = [
    ...EXTENSIONS_MANIFEST.mcpServer.files,
    ...EXTENSIONS_MANIFEST.bridges.flatMap(b => b.files),
  ]

  for (const file of allFiles) {
    const actualSha = sha256Lf(resolve(repoRoot, file.path))
    assert.equal(file.sha256, actualSha, `SHA-256 mismatch for ${file.path}`)
    assert.ok(file.githubUrl.startsWith('https://github.com/siddtheshah/comfi/blob/'))
    assert.ok(file.githubUrl.endsWith(`/${file.path}`))
  }
})

test('renderBridgeTemplate replaces placeholders and rejects missing context values', () => {
  const rendered = renderBridgeTemplate(
    '{"args":["{{COMFI_REPO_PATH}}/cli.js"],"rpc":"{{COMFI_RPC_URL}}","prog":"{{COMFI_PROGRAM_ID}}","app":"{{COMFI_APP_URL}}"}',
    {
      repoPath: '/Users/demo/comfi',
      rpcUrl: 'https://api.devnet.solana.com',
      programId: '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP',
      appUrl: 'https://app.comfi.xyz',
    }
  )
  assert.equal(
    rendered,
    '{"args":["/Users/demo/comfi/cli.js"],"rpc":"https://api.devnet.solana.com","prog":"3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP","app":"https://app.comfi.xyz"}'
  )

  assert.throws(
    () =>
      renderBridgeTemplate('{{COMFI_RPC_URL}}', {
        repoPath: '',
        rpcUrl: 'http://127.0.0.1:8899',
        programId: '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP',
        appUrl: 'http://127.0.0.1:5173',
      }),
    /non-empty/
  )
})

test('verification metadata tags and JSON-LD expose GitHub links and SHA-256 checksums for page verification', () => {
  const tags = buildVerificationMetadataTags(EXTENSIONS_MANIFEST)
  const hasRepoLink = tags.some(t => t.tag === 'link' && t.attrs.rel === 'source' && t.attrs.href === EXTENSIONS_MANIFEST.repositoryUrl)
  const hasVerifyLink = tags.some(t => t.tag === 'link' && t.attrs.rel === 'verification' && t.attrs.href === EXTENSIONS_MANIFEST.manifestGithubUrl)
  const hasManifestHash = tags.some(t => t.tag === 'meta' && t.attrs.name === 'comfi:extensions-manifest-sha256' && t.attrs.content === EXTENSIONS_MANIFEST.manifestSha256)
  const hasMcpHash = tags.some(t => t.tag === 'meta' && t.attrs.name === 'comfi:mcp-server-sha256' && t.attrs.content === EXTENSIONS_MANIFEST.mcpServer.sha256)

  assert.ok(hasRepoLink)
  assert.ok(hasVerifyLink)
  assert.ok(hasManifestHash)
  assert.ok(hasMcpHash)

  for (const bridge of EXTENSIONS_MANIFEST.bridges) {
    assert.ok(
      tags.some(t => t.tag === 'meta' && t.attrs.name === `comfi:bridge:${bridge.id}:sha256` && t.attrs.content === bridge.sha256),
      `Missing SHA-256 meta tag for bridge ${bridge.id}`
    )
    assert.ok(
      tags.some(t => t.tag === 'meta' && t.attrs.name === `comfi:bridge:${bridge.id}:github` && t.attrs.content === bridge.githubUrl),
      `Missing GitHub meta tag for bridge ${bridge.id}`
    )
  }

  const jsonLd = buildVerificationJsonLd(EXTENSIONS_MANIFEST)
  assert.equal(jsonLd.codeRepository, EXTENSIONS_MANIFEST.repositoryUrl)
  assert.equal(jsonLd.identifier.value, EXTENSIONS_MANIFEST.manifestSha256)
  assert.equal(jsonLd.hasPart.length, 1 + EXTENSIONS_MANIFEST.bridges.length)
})
