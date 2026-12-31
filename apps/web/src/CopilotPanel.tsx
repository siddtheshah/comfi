import { Connection } from '@solana/web3.js'
import { fetchGovernance } from './governance'
import { describeGovernance } from './copilot-operator'
import { CopyAddress } from './CopyAddress'
import { FC, FormEvent, useEffect, useMemo, useState } from 'react'
import type { PoolItem } from './data'
import { formatUsdc, quorumHealth } from './solana'
import { AiBridgesPanel } from './AiBridgesPanel'
import type {
  CopilotMessage,
  CopilotPoolSnapshot,
  DecisionAuditEntry,
} from './copilot-types'
import {
  appendAuditEntry,
  clearAuditLog,
  evaluatePoolGovernance,
  loadAuditLog,
  loadCopilotConfig,
  processCopilotQuery,
} from './copilot-engine'

interface CopilotPanelProps {
  isOpen: boolean
  onClose: () => void
  selectedPool: PoolItem | null
  networkName: string
  rpcUrl?: string
  programId?: string
  walletConnected: boolean
  walletAddress?: string
}

type Tab = 'chat' | 'bridges' | 'autonomy' | 'audit' | 'insights'

export const CopilotPanel: FC<CopilotPanelProps> = ({
  isOpen,
  onClose,
  selectedPool,
  networkName,
  rpcUrl,
  programId,
  walletConnected,
  walletAddress,
}) => {
  const [tab, setTab] = useState<Tab>('chat')
  const [config] = useState(() => ({ ...loadCopilotConfig(), tier: 'advisory' as const }))
  const [auditLog, setAuditLog] = useState<DecisionAuditEntry[]>(() => loadAuditLog())
  const [queryInput, setQueryInput] = useState('')
  const [messages, setMessages] = useState<CopilotMessage[]>([
    {
      id: 'welcome-1',
      sender: 'assistant',
      timestamp: Date.now(),
      confidenceScore: 99,
      text: 'Hello! I am your ComFi Copilot. I can explain the loaded pool metrics and suggest actions. Ask about rollover, ballots or payments to refresh on-chain records. I cannot sign transactions.',
    },
  ])
  const [evaluating, setEvaluating] = useState(false)
  const [actionNotice, setActionNotice] = useState<string | null>(null)

  // Construct pool snapshot from selectedPool
  const poolSnapshot: CopilotPoolSnapshot | null = useMemo(() => {
    if (!selectedPool?.chain.metrics) return null
    const chain = selectedPool.chain
    const metrics = chain.metrics!
    return {
      id: selectedPool.id,
      name: selectedPool.name,
      address: chain.address,
      balance: chain.balanceUsdc,
      memberCount: chain.memberCount,
      memberCap: chain.memberCap,
      currentCycle: Number(chain.currentCycle),
      cycleStartedAt: Number(chain.cycleStartedAt),
      cycleDurationSeconds: Number(chain.cycleDurationSeconds),
      isLocked: metrics.isLocked,
      isClosing: metrics.isClosing,
      voteThreshold: chain.voteThreshold,
      votingPeriodSeconds: Number(chain.votingPeriodSeconds),
      totalSurplus: formatUsdc(metrics.totalNonConferredCapital),
    }
  }, [selectedPool])

  const handleClearAudit = () => {
    clearAuditLog()
    setAuditLog([])
  }

  async function inspectGovernance() {
    if (!rpcUrl || !programId || !poolSnapshot?.address) throw new Error('Select an on-chain pool with a configured network.')
    const snapshot = await fetchGovernance(new Connection(rpcUrl, 'confirmed'), programId, poolSnapshot.address)
    return { snapshot, description: describeGovernance(snapshot, walletAddress) }
  }

  const runEvaluation = async () => {
    if (!poolSnapshot) {
      setActionNotice('Please select an active pool to evaluate.')
      return
    }
    setEvaluating(true)
    try {
      const { snapshot, description } = await inspectGovernance()
      const decisions = evaluatePoolGovernance({ ...poolSnapshot,
        isLocked: snapshot.pool.metrics.isLocked, isClosing: snapshot.pool.metrics.isClosing,
        cycleStartedAt: undefined,
      }, config, Number(snapshot.now))
      setMessages(prev => [...prev, { id: `audit-${Date.now()}`, timestamp: Date.now(), sender: 'assistant', text: description }])
      setTab('chat')
      if (decisions.length === 0) {
        setActionNotice('Refreshed governance, payments and closure records.')
      } else {
        let currentLogs = auditLog
        for (const d of decisions) {
          currentLogs = appendAuditEntry(d)
        }
        setAuditLog(currentLogs)
        setActionNotice(`Recorded ${decisions.length} recommendation(s) from the loaded pool metrics.`)
      }
    } catch (error) {
      setActionNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setEvaluating(false)
    }
  }

  // Handle conversational query submission
  const handleQuerySubmit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = queryInput.trim()
    if (!trimmed) return

    const userMsg: CopilotMessage = {
      id: `user-${Date.now()}`,
      sender: 'user',
      timestamp: Date.now(),
      text: trimmed,
    }

    const query = trimmed.toLowerCase()
    const metrics = selectedPool?.chain.metrics
    let assistantMsg: CopilotMessage
    if (/withdraw|payment|rebate|crank|roll|cycle|deadline|proposal|execute|vote|refund|claim|vouch|invite|pending|run|clos|ballot|recover|budget|staged|liabilit|settle|outstanding|committed/.test(query)) {
      setEvaluating(true)
      let description
      try {
        description = (await inspectGovernance()).description
      } catch (error) {
        description = `Unable to refresh governance. ${error instanceof Error ? error.message : String(error)}`
      } finally {
        setEvaluating(false)
      }
      assistantMsg = { id: `msg-${Date.now()}`, sender: 'assistant', timestamp: Date.now(),
        text: `${description}\nNo transaction has been submitted.` }
    } else if (/quorum|participation|locked/.test(query) && metrics && selectedPool) {
      const health = quorumHealth(metrics, selectedPool.chain.memberCount)
      assistantMsg = { id: `msg-${Date.now()}`, sender: 'assistant', timestamp: Date.now(), text: `Funded participation: ${metrics.fundedMemberCount} / ${selectedPool.chain.memberCount} (${(health.participationBps / 100).toFixed(2)}%). Minimum: ${metrics.minQuorumMembers} members and ${(metrics.minQuorumBps / 100).toFixed(2)}%. Quorum ${health.satisfied ? 'satisfied' : 'below minimum'}. Pool ${metrics.isClosing ? 'closing' : metrics.isLocked ? 'locked' : 'unlocked'}.` }
    } else {
      assistantMsg = processCopilotQuery(trimmed, poolSnapshot, config)
    }

    setMessages(prev => [...prev, userMsg, assistantMsg])
    setQueryInput('')

    // Append to audit log if action suggestion exists
    if (assistantMsg.actionSuggestion) {
      const entry: DecisionAuditEntry = {
        id: `audit-query-${Date.now()}`,
        timestamp: Date.now(),
        tier: config.tier,
        actionType: assistantMsg.actionSuggestion.actionType,
        title: `Copilot Query: "${trimmed}"`,
        rationale: assistantMsg.text,
        confidenceScore: assistantMsg.confidenceScore ?? 95,
        status: 'recommended',
        poolId: poolSnapshot?.id,
        proposalId: assistantMsg.actionSuggestion.proposalId,
      }
      const updated = appendAuditEntry(entry)
      setAuditLog(updated)
    }
  }

  const handleSuggestedPrompt = (prompt: string) => {
    setQueryInput(prompt)
  }

  // Keyboard shortcut ESC
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose])

  if (!isOpen) return null

  return (
    <div className="copilot-overlay" data-testid="copilot-panel">
      <div className="copilot-container">
        {/* Header */}
        <header className="copilot-header">
          <div className="copilot-header-brand">
            <div className="copilot-brand-icon">🤖</div>
            <div>
              <div className="copilot-brand-title">
                <h2>ComFi Copilot</h2>
                <span className="copilot-tier-pill" style={{ color: '#3182ce', backgroundColor: '#ebf8ff' }}>Advisory</span>
              </div>
              <p className="copilot-subtitle">
                Pool Assistant · {networkName}
              </p>
            </div>
          </div>
          <div className="copilot-header-actions">
            <button
              className="copilot-eval-btn"
              onClick={runEvaluation}
              disabled={evaluating}
              title="Review quorum and cycle metrics"
            >
              ⚡ {evaluating ? 'Analyzing…' : 'Run Audit'}
            </button>
            <button className="copilot-close-btn" onClick={onClose} aria-label="Close Copilot">
              ×
            </button>
          </div>
        </header>

        {/* Action Notice */}
        {actionNotice && (
          <div className="copilot-notice">
            <span>{actionNotice}</span>
            <button onClick={() => setActionNotice(null)}>×</button>
          </div>
        )}

        {/* Tabs */}
        <nav className="copilot-tabs">
          <button
            className={`copilot-tab ${tab === 'chat' ? 'active' : ''}`}
            onClick={() => setTab('chat')}
          >
            💬 Assistant
          </button>
          <button
            className={`copilot-tab ${tab === 'bridges' ? 'active' : ''}`}
            onClick={() => setTab('bridges')}
            data-testid="copilot-bridges-tab"
          >
            🔌 AI Bridges
          </button>
          <button
            className={`copilot-tab ${tab === 'autonomy' ? 'active' : ''}`}
            onClick={() => setTab('autonomy')}
          >
            ⚙️ Autonomy & Risk
          </button>
          <button
            className={`copilot-tab ${tab === 'audit' ? 'active' : ''}`}
            onClick={() => setTab('audit')}
          >
            📜 Audit Log ({auditLog.length})
          </button>
          <button
            className={`copilot-tab ${tab === 'insights' ? 'active' : ''}`}
            onClick={() => setTab('insights')}
          >
            📊 Pool Insights
          </button>
        </nav>

        {/* Content Body */}
        <div className="copilot-body">
          <p className="copilot-section-desc">Advisory only. Governance queries read confirmed chain records. Transaction signing is unavailable.</p>
          {/* TAB 1: Conversational Chat */}
          {tab === 'chat' && (
            <div className="copilot-chat-view">
              <div className="copilot-messages-list">
                {messages.map(msg => (
                  <div key={msg.id} className={`copilot-msg-bubble ${msg.sender}`}>
                    <div className="copilot-msg-header">
                      <strong>{msg.sender === 'user' ? 'You' : 'ComFi Copilot'}</strong>
                      {msg.confidenceScore != null && (
                        <span className="copilot-confidence-pill">
                          {msg.confidenceScore}% confidence
                        </span>
                      )}
                    </div>
                    <p className="copilot-msg-text" style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{msg.text}</p>
                  </div>
                ))}
              </div>

              {/* Suggested Prompts */}
              <div className="copilot-suggested-prompts">
                <span className="copilot-suggest-label">Suggested:</span>
                <button
                  className="copilot-chip"
                  onClick={() => handleSuggestedPrompt('What is our quorum status?')}
                >
                  What is our quorum status?
                </button>
                <button
                  className="copilot-chip"
                  onClick={() => handleSuggestedPrompt('Show rollover, payments and closure ballots')}
                >
                  Rollover and closure
                </button>
              </div>

              {/* Chat Input Form */}
              <form className="copilot-chat-form" onSubmit={handleQuerySubmit}>
                <input
                  type="text"
                  className="copilot-chat-input"
                  placeholder="Ask Copilot about quorum or cycle deadlines…"
                  value={queryInput}
                  onChange={e => setQueryInput(e.target.value)}
                />
                <button type="submit" className="copilot-send-btn" disabled={evaluating || !queryInput.trim()}>
                  Send
                </button>
              </form>
            </div>
          )}

          {/* TAB 1B: Embedded AI Bridges & Local MCP */}
          {tab === 'bridges' && (
            <AiBridgesPanel
              rpcUrl={rpcUrl ?? 'http://127.0.0.1:8899'}
              programId={programId ?? '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP'}
            />
          )}

          {tab === 'autonomy' && (
            <section className="copilot-section">
              <h3 className="copilot-section-title">Advisory mode</h3>
              <p className="copilot-section-desc">
                Copilot reviews pool metrics and recommends actions. Supervised and autonomous modes are
                planned for the browser extension and require wallet permissions.
              </p>
            </section>
          )}

          {/* TAB 3: Decision & Audit Log */}
          {tab === 'audit' && (
            <div className="copilot-audit-view">
              <div className="copilot-audit-head">
                <div>
                  <h3 className="copilot-section-title">Copilot Audit Log</h3>
                  <p className="copilot-section-desc">
                    Recommendations stored in this browser.
                  </p>
                </div>
                {auditLog.length > 0 && (
                  <button className="copilot-clear-btn" onClick={handleClearAudit}>
                    Clear Log
                  </button>
                )}
              </div>

              {auditLog.length === 0 ? (
                <div className="copilot-empty-state">
                  <p>No audit decisions recorded yet.</p>
                  <button className="copilot-eval-btn" onClick={runEvaluation}>
                    ⚡ Run Governance Evaluation
                  </button>
                </div>
              ) : (
                <div className="copilot-audit-stream">
                  {auditLog.map(entry => {
                    const unverified = entry.status === 'executed'
                    const status = unverified ? 'unverified' : entry.status
                    return (
                      <div key={entry.id} className={`copilot-audit-entry ${status}`}>
                        <div className="copilot-audit-entry-top">
                          <span className={`copilot-status-badge ${status}`}>
                            {status.toUpperCase()}
                          </span>
                          <strong className="copilot-audit-title">{unverified ? 'Previous execution record' : entry.title}</strong>
                          <span className="copilot-audit-time">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                        </div>
                        <p className="copilot-audit-rationale">{unverified ? 'This record has no on-chain confirmation.' : entry.rationale}</p>
                        <div className="copilot-audit-meta">
                          <span className="copilot-score-chip">
                            Confidence: <b>{entry.confidenceScore}%</b>
                          </span>
                          <span className="copilot-tier-chip">Tier: {entry.tier}</span>
                          {entry.proposalId != null && (
                            <span className="copilot-prop-chip">Proposal #{entry.proposalId}</span>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 4: Pool Insights */}
          {tab === 'insights' && (
            <div className="copilot-insights-view">
              <h3 className="copilot-section-title">Live Pool Governance Telemetry</h3>
              {poolSnapshot ? (
                <div className="copilot-insights-grid">
                  <div className="copilot-insight-card">
                    <small>Active Pool</small>
                    <strong>{poolSnapshot.name}</strong>
                    {poolSnapshot.address && <span>Address <CopyAddress address={poolSnapshot.address} label="pool address" short={6} /></span>}
                  </div>

                  <div className="copilot-insight-card">
                    <small>Quorum Participation</small>
                    <strong>
                      {poolSnapshot.memberCount} / {poolSnapshot.memberCap} Members
                    </strong>
                    <span>Vote threshold: {(poolSnapshot.voteThreshold ?? 0) / 100}%</span>
                  </div>

                  <div className="copilot-insight-card">
                    <small>Cycle Schedule</small>
                    <strong>Cycle #{poolSnapshot.currentCycle}</strong>
                    <span>Duration: {poolSnapshot.cycleDurationSeconds} seconds</span>
                  </div>

                  <div className="copilot-insight-card">
                    <small>Governance</small>
                    <span>Run Audit to refresh proposals, payments and closure status.</span>
                  </div>
                </div>
              ) : (
                <div className="copilot-empty-state">
                  <p>Select a pool with a current account layout to inspect its metrics.</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
