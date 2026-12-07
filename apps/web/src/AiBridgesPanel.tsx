import { CopyAddressButton } from './CopyAddress'
import { FC, useMemo, useState } from 'react'
import {
  EXTENSIONS_MANIFEST,
  basename,
  renderBridgeTemplate,
  type BridgeManifestEntry,
  type ExtensionFileEntry,
} from './extensions-bridges'

interface AiBridgesPanelProps {
  rpcUrl: string
  programId: string
}

export const AiBridgesPanel: FC<AiBridgesPanelProps> = ({ rpcUrl, programId }) => {
  const [selectedBridgeId, setSelectedBridgeId] = useState<string>(
    EXTENSIONS_MANIFEST.bridges[0]?.id ?? 'antigravity'
  )
  const [repoPath, setRepoPath] = useState<string>('/path/to/comfi')
  const [showRawVerified, setShowRawVerified] = useState<boolean>(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const appUrl = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173'

  const selectedBridge: BridgeManifestEntry = useMemo(() => {
    return (
      EXTENSIONS_MANIFEST.bridges.find(b => b.id === selectedBridgeId) ??
      EXTENSIONS_MANIFEST.bridges[0]
    )
  }, [selectedBridgeId])

  const getDisplayContent = (file: ExtensionFileEntry): string => {
    if (showRawVerified) return file.content
    return renderBridgeTemplate(file.content, {
      repoPath: repoPath.trim() || '/path/to/comfi',
      rpcUrl,
      programId,
      appUrl,
    })
  }

  const handleCopy = async (label: string, text: string) => {
    setErrorMessage(null)
    setStatusMessage(null)
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      setErrorMessage('Clipboard API is unavailable in this browser context.')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setStatusMessage(`Copied ${label} to clipboard.`)
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? `Clipboard write failed: ${err.message}` : 'Clipboard write failed.')
    }
  }

  const handleDownload = (file: ExtensionFileEntry) => {
    setErrorMessage(null)
    const content = getDisplayContent(file)
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = basename(file.path)
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    setStatusMessage(`Downloaded ${basename(file.path)}.`)
  }

  return (
    <div className="copilot-bridges-view" data-testid="ai-bridges-panel">
      <section className="copilot-section">
        <h3 className="copilot-section-title">Connect Your Own AI (Local MCP Server)</h3>
        <p className="copilot-section-desc">
          Use your existing Antigravity, Claude, ChatGPT, Cursor, or Codex subscription with ComFi.
          All tools run locally via <code>@comfi/mcp-server</code>; write actions return browser
          signing links so private keys never leave your wallet.
        </p>

        <div className="bridges-verify-banner">
          <div>
            <strong>Source Verification</strong>
            <div className="bridges-verify-meta">
              <span>
                Manifest SHA-256: <code>{EXTENSIONS_MANIFEST.manifestSha256.slice(0, 16)}…</code>
              </span>
              <span>
                MCP Server SHA-256: <code>{EXTENSIONS_MANIFEST.mcpServer.sha256.slice(0, 16)}…</code>
              </span>
            </div>
          </div>
          <div className="bridges-verify-links">
            <a href={EXTENSIONS_MANIFEST.mcpServer.githubUrl} target="_blank" rel="noreferrer">
              MCP Server on GitHub ↗
            </a>
            <a href={EXTENSIONS_MANIFEST.manifestGithubUrl} target="_blank" rel="noreferrer">
              Full Checksum Manifest ↗
            </a>
          </div>
        </div>

        <div className="bridges-config-grid">
          <label className="bridges-field">
            <span>Local ComFi Repo Path</span>
            <input
              type="text"
              value={repoPath}
              onChange={e => setRepoPath(e.target.value)}
              placeholder="/path/to/comfi"
            />
          </label>
          <label className="bridges-field">
            <span>Active RPC URL</span>
            <input type="text" value={rpcUrl} readOnly />
          </label>
          <label className="bridges-field">
            <span>ComFi Program ID</span>
            <input type="text" value={programId} readOnly />
            {programId && <CopyAddressButton address={programId} label="program address" />}
          </label>
        </div>

        <div className="bridges-mode-row">
          <label className="bridges-raw-toggle">
            <input
              type="checkbox"
              checked={showRawVerified}
              onChange={e => setShowRawVerified(e.target.checked)}
            />
            <span>Show exact raw checksummed template (matches SHA-256 byte-for-byte)</span>
          </label>
        </div>
      </section>

      {statusMessage && (
        <div className="copilot-notice">
          <span>{statusMessage}</span>
          <button onClick={() => setStatusMessage(null)}>×</button>
        </div>
      )}
      {errorMessage && (
        <div className="copilot-notice" style={{ borderColor: '#e53e3e', color: '#9b2c2c' }}>
          <span>{errorMessage}</span>
          <button onClick={() => setErrorMessage(null)}>×</button>
        </div>
      )}

      <div className="bridges-provider-pills" role="tablist" aria-label="AI Provider Bridges">
        {EXTENSIONS_MANIFEST.bridges.map(bridge => (
          <button
            key={bridge.id}
            role="tab"
            aria-selected={selectedBridge.id === bridge.id}
            className={`bridges-provider-pill ${selectedBridge.id === bridge.id ? 'active' : ''}`}
            onClick={() => setSelectedBridgeId(bridge.id)}
          >
            <strong>{bridge.provider}</strong>
            <small>{bridge.transport}</small>
          </button>
        ))}
      </div>

      {selectedBridge && (
        <section className="copilot-section bridges-detail-card">
          <div className="bridges-detail-head">
            <div>
              <h4>{selectedBridge.name}</h4>
              <p className="copilot-section-desc">{selectedBridge.description}</p>
            </div>
            <a href={selectedBridge.githubUrl} target="_blank" rel="noreferrer" className="bridges-gh-link">
              View on GitHub ↗
            </a>
          </div>

          <div className="bridges-checksum-row">
            <span>
              Bridge SHA-256: <code>{selectedBridge.sha256}</code>
            </span>
          </div>

          <ol className="bridges-steps-list">
            {selectedBridge.installSteps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>

          <div className="bridges-files-list">
            {selectedBridge.files.map(file => {
              const displayed = getDisplayContent(file)
              return (
                <div key={file.path} className="bridges-file-card">
                  <div className="bridges-file-head">
                    <div>
                      <strong>{file.path}</strong>
                      <div className="bridges-file-hash">
                        SHA-256: <code>{file.sha256}</code> · {file.bytes} bytes
                      </div>
                    </div>
                    <div className="bridges-file-actions">
                      <button
                        type="button"
                        className="bridges-btn"
                        onClick={() => void handleCopy(basename(file.path), displayed)}
                      >
                        Copy
                      </button>
                      <button
                        type="button"
                        className="bridges-btn"
                        onClick={() => handleDownload(file)}
                      >
                        Download
                      </button>
                      <a
                        href={file.githubUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="bridges-btn bridges-btn-link"
                      >
                        GitHub ↗
                      </a>
                    </div>
                  </div>
                  <pre className="bridges-code-block">
                    <code>{displayed}</code>
                  </pre>
                </div>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
