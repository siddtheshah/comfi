import manifestData from './generated/extensions-manifest.json' with { type: 'json' }

export interface ExtensionFileEntry {
  path: string
  sha256: string
  bytes: number
  githubUrl: string
  rawGithubUrl: string
  content: string
}

export interface BridgeManifestEntry {
  id: string
  provider: string
  name: string
  transport: 'stdio' | 'streamable-http' | string
  description: string
  githubUrl: string
  sha256: string
  installSteps: string[]
  files: ExtensionFileEntry[]
}

export interface ExtensionsManifest {
  schemaVersion: number
  repositoryUrl: string
  branch: string
  gitCommit: string
  manifestGithubUrl: string
  manifestSha256: string
  mcpServer: {
    name: string
    version: string
    path: string
    githubUrl: string
    sha256: string
    files: ExtensionFileEntry[]
  }
  bridges: BridgeManifestEntry[]
}

export interface BridgeTemplateContext {
  repoPath: string
  rpcUrl: string
  programId: string
  appUrl: string
}

export const EXTENSIONS_MANIFEST: ExtensionsManifest = manifestData as ExtensionsManifest

export function renderBridgeTemplate(content: string, ctx: BridgeTemplateContext): string {
  if (typeof content !== 'string') {
    throw new Error('Bridge template content must be a string.')
  }
  const repoPath = ctx.repoPath.trim()
  const rpcUrl = ctx.rpcUrl.trim()
  const programId = ctx.programId.trim()
  const appUrl = ctx.appUrl.trim()
  if (!repoPath || !rpcUrl || !programId || !appUrl) {
    throw new Error('Bridge template context requires non-empty repoPath, rpcUrl, programId, and appUrl.')
  }
  return content
    .replaceAll('{{COMFI_REPO_PATH}}', repoPath)
    .replaceAll('{{COMFI_RPC_URL}}', rpcUrl)
    .replaceAll('{{COMFI_PROGRAM_ID}}', programId)
    .replaceAll('{{COMFI_APP_URL}}', appUrl)
}

export function basename(filePath: string): string {
  const parts = filePath.split('/')
  return parts[parts.length - 1] || filePath
}

export interface VerificationMetaTag {
  tag: 'meta' | 'link'
  attrs: Record<string, string>
}

export function buildVerificationMetadataTags(manifest: ExtensionsManifest): VerificationMetaTag[] {
  const tags: VerificationMetaTag[] = [
    { tag: 'link', attrs: { rel: 'source', href: manifest.repositoryUrl } },
    { tag: 'link', attrs: { rel: 'verification', href: manifest.manifestGithubUrl } },
    { tag: 'meta', attrs: { name: 'comfi:repository', content: manifest.repositoryUrl } },
    { tag: 'meta', attrs: { name: 'comfi:git-branch', content: manifest.branch } },
    { tag: 'meta', attrs: { name: 'comfi:git-commit', content: manifest.gitCommit } },
    { tag: 'meta', attrs: { name: 'comfi:extensions-manifest-sha256', content: manifest.manifestSha256 } },
    { tag: 'meta', attrs: { name: 'comfi:mcp-server-sha256', content: manifest.mcpServer.sha256 } },
    { tag: 'meta', attrs: { name: 'comfi:mcp-server-github', content: manifest.mcpServer.githubUrl } },
  ]

  for (const bridge of manifest.bridges) {
    tags.push(
      { tag: 'meta', attrs: { name: `comfi:bridge:${bridge.id}:sha256`, content: bridge.sha256 } },
      { tag: 'meta', attrs: { name: `comfi:bridge:${bridge.id}:github`, content: bridge.githubUrl } }
    )
  }

  return tags
}

export function buildVerificationJsonLd(manifest: ExtensionsManifest) {
  return {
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
}
