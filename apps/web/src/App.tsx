import { CopyAddress, CopyAddressButton } from './CopyAddress'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PoolItem } from './data'
import { fetchOnChainPools, onChainPoolToPoolItem, poolFromAccount, formatUsdc, quorumHealth } from './solana'
import { useWallet } from './wallet'
import { WalletModal } from './WalletModal'
import { Connection, PublicKey } from '@solana/web3.js'
import { PoolAccountSetup } from './PoolAccountSetup'
import { walletMemberships } from './pool-setup'
import { UserAccountPanel } from './UserAccountPanel'
import { ChainInspector } from './ChainInspector'
import { NetworkSwitcher } from './NetworkSwitcher'
import { NETWORK_LABELS } from './network'
import { CopilotPanel } from './CopilotPanel'
import { actionReview } from './rollover'
import { GovernanceView } from './GovernanceView'
import { AutomationDeployerRegistry, AutomationPanel } from './AutomationPanel'
import { PeopleView } from './PeopleView'
import { TreasuryView } from './TreasuryView'
import { PoolRules } from './PoolRules'
import { CreatePoolModal } from './CreatePoolModal'
import { InviteMembersModal } from './InviteMembersModal'
import { InviteAcceptanceView } from './InviteAcceptanceView'
import { InviteTrackingCard } from './InviteTrackingCard'
import { useInvitations } from './useInvitations'
import type { CreatePoolModalParams, InvitationPayload } from './invitation-types'

type View = 'overview' | 'pool' | 'account' | 'automations' | 'inspector'
const viewLabels = { overview: 'Community pools', account: 'User account', automations: 'Automations', inspector: 'Chain inspector' }
const poolTabs = [
  ['overview', 'Overview'], ['proposals', 'Proposals'], ['automations', 'Automations'],
  ['people', 'People'], ['treasury', 'Treasury'], ['invites', 'Onboarding'], ['rules', 'Rules'],
] as const
type PoolTab = typeof poolTabs[number][0]
const Icon = ({ children }: { children: string }) => <span className="icon" aria-hidden="true">{children}</span>

export function App() {
  const wallet = useWallet()
  const setupPending = wallet.walletMode === 'in-browser' && Boolean(wallet.inBrowserWallet.pending)
  const [view, setView] = useState<View>('overview')
  const [poolTab, setPoolTab] = useState<PoolTab>('overview')
  const poolSource = `${wallet.network}:${wallet.endpoint}:${wallet.programId}:${wallet.publicKey}`
  const activeSource = useRef(poolSource)
  activeSource.current = poolSource
  const poolRequest = useRef(0)
  const [poolSnapshot, setPoolSnapshot] = useState<{ source: string; pools: PoolItem[] }>({ source: poolSource, pools: [] })
  const onChainPools = poolSnapshot.source === poolSource ? poolSnapshot.pools : []
  const [poolError, setPoolError] = useState<string | null>(null)
  const [loadingPools, setLoadingPools] = useState(false)
  const [selected, setSelected] = useState<PoolItem | null>(null)
  const [menu, setMenu] = useState(false)
  const [notice, setNotice] = useState<ReactNode>('')
  const onboarding = useInvitations(setNotice)
  const [openInvitePool, setOpenInvitePool] = useState<InvitationPayload>()
  const [creatingPool, setCreatingPool] = useState(false)
  const [initializing, setInitializing] = useState(false)
  const [walletModalOpen, setWalletModalOpen] = useState(false)
  const [copilotOpen, setCopilotOpen] = useState(false)
  const [createPoolModalOpen, setCreatePoolModalOpen] = useState(false)
  const [accountPoolOpen, setAccountPoolOpen] = useState(false)
  const [inviteModalOpen, setInviteModalOpen] = useState(false)
  const [inviteAcceptOpen, setInviteAcceptOpen] = useState(false)
  const [inviteAcceptToken, setInviteAcceptToken] = useState('')

  const loadOnChainPools = useCallback(async (selectAddress?: string) => {
    const request = ++poolRequest.current
    const isCurrent = () => activeSource.current === poolSource && request === poolRequest.current
    setLoadingPools(true)
    setPoolError(null)
    const applyMemberships = async (items: PoolItem[]) => {
      for (const item of items) item.role = 'No pool membership'
      if (!wallet.publicKey || items.length === 0) return
      const members = await walletMemberships(new Connection(wallet.endpoint, 'confirmed'), new PublicKey(wallet.programId), items.map(item => item.chain), new PublicKey(wallet.publicKey))
      for (const item of items) {
        const member = members.get(item.chain.address)
        item.role = member ? `${member.role} · ${member.status}` : 'No pool membership'
      }
    }
    try {
      if (wallet.useLocalnetApi) {
        // First try the Vite local dev endpoint
        const response = await fetch('/__comfi/mock-wallet/pools')
        if (response.ok) {
          const data = await response.json() as { pools: { address: string; data: string; vaultBalanceAtomic: string }[] }
          if (!Array.isArray(data.pools)) throw new Error('Invalid localnet pools response')
          const items = data.pools.map(p => onChainPoolToPoolItem(poolFromAccount(p.address, p.data, p.vaultBalanceAtomic), wallet.publicKey))
          await applyMemberships(items)
          items.sort((a, b) => a.chain.id - b.chain.id)
          if (!isCurrent()) return []
          setPoolSnapshot({ source: poolSource, pools: items })
          if (selectAddress) {
            const match = items.find(i => i.address === selectAddress)
            if (match) setSelected(match)
          } else {
            setSelected(prev => {
              if (prev) {
                const refreshed = items.find(i => i.id === prev.id)
                return refreshed ?? null
              }
              return prev
            })
          }
          return items
        }
      }
      // Query the selected network directly when the local dev API does not apply.
      const rpc = wallet.endpoint
      const programId = wallet.programId
      if (rpc && programId) {
        const raw = await fetchOnChainPools(rpc, programId)
        const items = raw.map(p => onChainPoolToPoolItem(p, wallet.publicKey))
        await applyMemberships(items)
        if (!isCurrent()) return []
        setPoolSnapshot({ source: poolSource, pools: items })
        if (selectAddress) {
          const match = items.find(i => i.address === selectAddress)
          if (match) setSelected(match)
        } else {
          setSelected(prev => {
            if (prev) {
              const refreshed = items.find(i => i.id === prev.id)
              return refreshed ?? null
            }
            return prev
          })
        }
        return items
      }
    } finally {
      if (isCurrent()) setLoadingPools(false)
    }
    return []
  }, [poolSource, wallet.endpoint, wallet.publicKey, wallet.programId, wallet.useLocalnetApi])

  const refreshPools = useCallback(() => {
    const request = poolRequest.current + 1
    void loadOnChainPools().then(() => {}, error => {
      if (activeSource.current === poolSource && request === poolRequest.current) setPoolError(error instanceof Error ? error.message : String(error))
    })
  }, [loadOnChainPools, poolSource])

  useEffect(() => { refreshPools() }, [refreshPools])
  useEffect(() => {
    setSelected(null)
    setView(current => current === 'inspector' ? current : 'overview')
  }, [wallet.network, wallet.endpoint, wallet.programId])

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search)
      const token = urlParams.get('invite')
      if (token) {
        setInviteAcceptToken(token)
        setInviteAcceptOpen(true)
      } else if (window.location.hash.includes('invite=')) {
        const match = window.location.hash.match(/invite=([^&]+)/)
        if (match && match[1]) {
          setInviteAcceptToken(new URLSearchParams(`invite=${match[1]}`).get('invite') ?? '')
          setInviteAcceptOpen(true)
        }
      }
    }

  }, [])

  useEffect(() => {
    if (!openInvitePool || wallet.network !== openInvitePool.network || loadingPools || poolSnapshot.source !== poolSource) return
    let disposed = false
    const open = async () => {
      const match = onChainPools.find(pool => pool.address === openInvitePool.poolAddress)
      if (!match || wallet.programId !== openInvitePool.programId) throw new Error('The invited pool was not found on this Solana network.')
      if (openInvitePool.genesisHash !== await new Connection(wallet.endpoint, 'confirmed').getGenesisHash()) {
        throw new Error('Connect to the invitation’s original Solana cluster to open the pool.')
      }
      if (!disposed) {
        setSelected(match)
        setPoolTab('overview')
        setView('pool')
      }
    }
    void open().catch(error => {
      if (!disposed) setNotice(error instanceof Error ? error.message : String(error))
    }).finally(() => {
      if (!disposed) setOpenInvitePool(undefined)
    })
    return () => { disposed = true }
  }, [openInvitePool, wallet.network, wallet.programId, wallet.endpoint, loadingPools, poolSnapshot.source, poolSource, onChainPools])


  const openedAction = useRef(false)
  useEffect(() => {
    if (openedAction.current || !onChainPools.length || loadingPools) return
    try {
      const review = actionReview(window.location.search)
      if (!review) return
      const match = onChainPools.find(item => item.address === review.pool)
      if (!match) return setNotice('The linked pool is unavailable on this network.')
      if (review.wallet && wallet.publicKey !== review.wallet) {
        setNotice('Connect the wallet specified in the link to review this action.')
        return
      }
      openedAction.current = true
      setSelected(match)
      setPoolTab(review.tab)
      setView('pool')
      setNotice('')
    } catch (error) {
      openedAction.current = true
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }, [onChainPools, wallet.publicKey, loadingPools])

  const goPool = (pool: PoolItem, tab: PoolTab = 'overview') => {
    setSelected(pool)
    setPoolTab(tab)
    setView('pool')
    setMenu(false)
    window.scrollTo(0, 0)
  }

  const closeNotice = () => setNotice('')

  const createPool = async (customParams?: CreatePoolModalParams) => {
    if (wallet.walletMode !== 'mock') { setAccountPoolOpen(true); return }
    if (!wallet.useLocalnetApi) return setNotice('This test action requires the configured localnet RPC.')
    if (!wallet.connected || wallet.walletMode !== 'mock') return setNotice('Select and connect the mock wallet to use this localnet test action.')
    setCreatingPool(true)
    try {
      const body = customParams ? JSON.stringify({
        memberCap: customParams.memberCap,
        memberObligationAmount: customParams.memberObligationAmount,
        minimumDeposit: customParams.minimumDeposit,
        cycleDurationSeconds: customParams.cycleDurationDays * 86400,
        voteThresholdBps: customParams.voteThresholdBps,
        minQuorumMembers: customParams.minQuorumMembers,
        autoCloseCyclesThreshold: customParams.autoCloseCyclesThreshold,
        executionMode: customParams.executionMode,
        admissionMode: customParams.admissionMode,
      }) : undefined

      const response = await fetch('/__comfi/mock-wallet/create-pool', {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body,
      })
      const result = await response.json() as { pool?: string; error?: string }
      if (!response.ok || result.error || !result.pool) throw new Error(result.error ?? 'Localnet pool creation failed.')
      setNotice(<>Pool deployed on localnet: <CopyAddress address={result.pool} label="pool address" short={4} />.</>)
      setCreatePoolModalOpen(false)
      // Refresh on-chain pools and select the newly deployed pool
      await loadOnChainPools(result.pool)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Localnet pool creation failed.')
    } finally {
      setCreatingPool(false)
    }
  }

  const initialize = async () => {
    if (!wallet.useLocalnetApi) return setNotice('This test action requires the configured localnet RPC.')
    if (!wallet.connected || wallet.walletMode !== 'mock') return setNotice('Select and connect the mock wallet to use this localnet test action.')
    setInitializing(true)
    try {
      const response = await fetch('/__comfi/mock-wallet/initialize', { method: 'POST' })
      const result = await response.json() as { global?: string; error?: string }
      if (!response.ok || result.error || !result.global) throw new Error(result.error ?? 'Localnet initialization failed.')
      setNotice(<>Localnet deployer initialized: <CopyAddress address={result.global} label="deployer address" short={4} />.</>)
      await loadOnChainPools()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Localnet initialization failed.')
    } finally {
      setInitializing(false)
    }
  }

  const onStartPool = () => {
    if (wallet.walletMode !== 'mock') { setAccountPoolOpen(true); return }
    if (!wallet.useLocalnetApi) return setNotice('This test action requires the configured localnet RPC.')
    if (!wallet.connected || wallet.walletMode !== 'mock') return setNotice('Select and connect the mock wallet to use this localnet test action.')
    setCreatePoolModalOpen(true)
  }

  return <div className="app-shell">
    <aside className={menu ? 'sidebar open' : 'sidebar'}>
      <button className="brand" onClick={() => setView('overview')}><span className="brand-mark">c</span><span>comfi</span></button>
      <nav>
        <button className={view === 'overview' ? 'nav-active' : ''} onClick={() => { setView('overview'); setMenu(false) }}><Icon>⌂</Icon>My pools</button>
        {wallet.devMode && <button className={view === 'account' ? 'nav-active' : ''} onClick={() => { setView('account'); setMenu(false) }}><Icon>◎</Icon>User account</button>}
        {wallet.devMode && <button className={view === 'inspector' ? 'nav-active' : ''} onClick={() => { setView('inspector'); setMenu(false) }}><Icon>⌕</Icon>Chain inspector</button>}
        <button className={view === 'automations' ? 'nav-active' : ''} onClick={() => { setView('automations'); setMenu(false) }}><Icon>⚙</Icon>Automations</button>
        {wallet.devMode && <button data-testid="start-pool" disabled={creatingPool || initializing || setupPending} onClick={() => { onStartPool(); setMenu(false) }}><Icon>＋</Icon>Start a pool</button>}
        <button data-testid="side-copilot-btn" onClick={() => { setCopilotOpen(true); setMenu(false) }}><Icon>🤖</Icon>ComFi Copilot</button>
      </nav>
      <div className="side-pools">
        <p>Your spaces</p>
        {onChainPools.map(pool => (
          <button key={pool.id} onClick={() => goPool(pool)} className={selected?.id === pool.id && view === 'pool' ? 'side-selected' : ''}>
            <b className={`pool-glyph ${pool.accent}`}>{pool.icon}</b>
            <span>
              {pool.name}
              {pool.onChain && <small style={{ display: 'block', fontSize: '9px', opacity: 0.7 }}>On-chain · {pool.balance}</small>}
            </span>
          </button>
        ))}
      </div>
      <div className="sidebar-bottom">{wallet.publicKey ? <CopyAddress address={wallet.publicKey} label="connected wallet address" short={4} /> : <span>Wallet disconnected</span>}</div>
    </aside>
    <main>
      <header className="topbar">
        <button className="mobile-menu" onClick={() => setMenu(!menu)} aria-label="Open menu">☰</button>
        <div className="crumb">
          {view !== 'pool' ? (
            <>
              <span>{viewLabels[view]}</span>
              <strong>{NETWORK_LABELS[wallet.network]}</strong>
            </>
          ) : (
            <button className="back" onClick={() => setView('overview')}>← My pools</button>
          )}
        </div>
        <div className="top-actions">
          {wallet.devMode && <NetworkSwitcher />}
          <button
            className="copilot-toggle-btn"
            data-testid="copilot-toggle-btn"
            onClick={() => setCopilotOpen(true)}
            title="Open ComFi Delegated AI Pool Assistant"
          >
            🤖 Copilot
          </button>
          <button
            className="wallet-quick-btn"
            data-testid="open-accept-invite-btn"
            onClick={() => {
              setInviteAcceptToken('')
              setInviteAcceptOpen(true)
            }}
            title="Accept Community Pool Invitation"
          >
            📬 Accept Invite
          </button>
          <button
            className="wallet-quick-btn"
            onClick={() => setWalletModalOpen(true)}
            title="Open ComFi Wallet Manager"
          >
            ⚡ ComFi Wallet
          </button>
          {wallet.connected ? (
            <div className="wallet-status-group">
              <button
                className="wallet-status"
                data-testid="wallet-status"
                title="Open ComFi Wallet Manager"
                onClick={() => setWalletModalOpen(true)}
              >
                {wallet.walletLabel}{wallet.publicKey && ` · ${wallet.publicKey.slice(0, 4)}…${wallet.publicKey.slice(-4)}`}
              </button>
              {wallet.publicKey && <CopyAddressButton address={wallet.publicKey} label="active wallet address" />}
            </div>
          ) : (
            <button
              className="primary"
              data-testid="connect-wallet"
              onClick={() => {
                setWalletModalOpen(true)
              }}
            >
              Connect wallet
            </button>
          )}
        </div>
      </header>
      {wallet.inBrowserWallet.loadError && !walletModalOpen && (
        <div className="wallet-alert error">
          <span role="alert">{wallet.inBrowserWallet.loadError}</span>
          <button type="button" onClick={() => {
            wallet.setWalletMode('in-browser')
            setWalletModalOpen(true)
          }}>Recover wallet</button>
        </div>
      )}
      {wallet.devMode && wallet.connected && (
        <div className="localnet-banner" data-testid="localnet-wallet">
          {wallet.walletMode === 'mock'
            ? `${NETWORK_LABELS[wallet.network]} mock wallet connected`
            : wallet.walletMode === 'phantom'
              ? 'Phantom wallet connected'
              : wallet.walletMode === 'backpack'
                ? 'Backpack wallet connected'
                : 'ComFi In-Browser wallet connected'} · <CopyAddress address={wallet.endpoint} label="RPC URL" />
        </div>
      )}
      <WalletModal isOpen={walletModalOpen} onClose={() => setWalletModalOpen(false)} onSetup={() => { setInviteAcceptOpen(false); setAccountPoolOpen(false); setView('account') }} />
      <CopilotPanel
        isOpen={copilotOpen}
        onClose={() => setCopilotOpen(false)}
        selectedPool={selected}
        networkName={NETWORK_LABELS[wallet.network]}
        rpcUrl={wallet.endpoint}
        programId={wallet.programId}
        walletConnected={wallet.connected}
        walletAddress={wallet.publicKey}
      />
      {accountPoolOpen && !setupPending && <PoolAccountSetup key={`${poolSource}:${wallet.walletMode}`} onClose={() => setAccountPoolOpen(false)} onAccount={() => { setAccountPoolOpen(false); setView('account') }} onCreated={address => {
        setAccountPoolOpen(false)
        setView('overview')
        setNotice(<>Pool creation verified: <CopyAddress address={address} label="pool address" short={4} />.</>)
        void loadOnChainPools(address).catch(error => setPoolError(error instanceof Error ? error.message : String(error)))
      }} />}
      <CreatePoolModal
        isOpen={createPoolModalOpen}
        onClose={() => setCreatePoolModalOpen(false)}
        onSubmit={createPool}
        creating={creatingPool}
      />
      <InviteMembersModal
        isOpen={inviteModalOpen}
        onClose={() => setInviteModalOpen(false)}
        poolAddress={selected?.address ?? ''}
        poolName={selected?.name ?? ''}
        inviterAddress={wallet.publicKey ?? ''}
        admissionMode={selected?.admissionMode ?? 'InviteVouched'}
        memberObligationAmount={selected?.memberObligationAmount}
        cycleDurationDays={selected?.cycleDurationSeconds ? Math.round(selected.cycleDurationSeconds / 86400) : undefined}
        onInviteCreated={(invite) => {
          setNotice(`Invitation created for ${invite.candidateName ?? 'prospective member'}!`)
        }}
      />
      <InviteAcceptanceView
        key={inviteAcceptOpen ? inviteAcceptToken : 'closed'}
        isOpen={inviteAcceptOpen && !walletModalOpen}
        onClose={() => setInviteAcceptOpen(false)}
        token={inviteAcceptToken}
        connectedWalletAddress={wallet.publicKey}
        onConnectWallet={() => setWalletModalOpen(true)}
        onOpenPool={async payload => {
          if (!payload.network) throw new Error('The invitation does not specify a Solana network.')
          wallet.setNetwork(payload.network)
          setOpenInvitePool(payload)
        }}
      />
      {poolError && view !== 'inspector' && <div className="pool-error" role="alert">Could not load pools on {NETWORK_LABELS[wallet.network]}: {poolError}</div>}
      {notice && <div className="toast" role="status"><span>{notice}</span><button aria-label="Dismiss notice" onClick={closeNotice}>×</button></div>}
      {view === 'account' && <UserAccountPanel key={`${wallet.network}:${wallet.endpoint}:${wallet.walletMode}:${setupPending ? wallet.inBrowserWallet.publicKey : wallet.publicKey}`} />}
      {wallet.devMode && view === 'inspector' && <ChainInspector key={`${wallet.network}:${wallet.endpoint}:${wallet.programId}`} />}
      {view === 'automations' && <AutomationDeployerRegistry key={`${poolSource}:${wallet.walletMode}`} />}
      {view === 'overview' && (
        <Overview
          networkName={NETWORK_LABELS[wallet.network]}
          devMode={wallet.devMode}
          pools={onChainPools}
          onChainCount={onChainPools.length}
          onRefresh={refreshPools}
          loadingPools={loadingPools}
          onSelect={goPool}
          onInitialize={wallet.useLocalnetApi && wallet.walletMode === 'mock' ? initialize : undefined}
          onStart={wallet.devMode && !setupPending ? createPool : undefined}
          onOpenCreateModal={wallet.useLocalnetApi && wallet.walletMode === 'mock' ? onStartPool : undefined}
          creatingPool={creatingPool}
          initializing={initializing}
        />
      )}
      {view === 'pool' && selected && (
        <Pool
          key={selected.chain.address}
          activeTab={poolTab}
          setActiveTab={setPoolTab}
          networkName={NETWORK_LABELS[wallet.network]}
          pool={selected}
          walletAddress={wallet.publicKey}
          onboarding={onboarding}
          onInvite={wallet.connected && (wallet.walletMode !== 'mock' || selected.admissionMode === 'Open') &&
            selected.role?.endsWith(' · Active') && selected.chain.metrics && !selected.chain.metrics.isClosing
            ? () => setInviteModalOpen(true) : undefined}
          onRefreshPools={loadOnChainPools}
        />
      )}
    </main>
  </div>
}

function Overview({
  networkName,
  devMode,
  pools,
  onChainCount,
  onRefresh,
  loadingPools,
  onSelect,
  onInitialize,
  onStart,
  onOpenCreateModal,
  creatingPool,
  initializing,
}: {
  networkName: string
  devMode: boolean
  pools: PoolItem[]
  onChainCount: number
  onRefresh: () => void
  loadingPools: boolean
  onSelect: (pool: PoolItem, tab?: PoolTab) => void
  onInitialize?: () => void
  onStart?: () => void
  onOpenCreateModal?: () => void
  creatingPool: boolean
  initializing: boolean
}) {
  const totalBalance = useMemo(() => formatUsdc(pools.reduce((sum, pool) => sum + pool.chain.vaultBalanceAtomic, 0n)), [pools])

  return <section className="page overview">
    <div className="hero">
      <div>
        <span className="eyebrow">YOUR COMMUNITY FUNDS</span>
        <h1>Money is clearer<br />when it’s shared.</h1>
        <p>See what your communities are saving, deciding, and spending — all in one calm place.</p>
      </div>
      <div className="localnet-controls">
        {onInitialize && <button className="outline localnet-init" data-testid="initialize-localnet" disabled={initializing || creatingPool} onClick={() => void onInitialize()}>
          {initializing ? 'Initializing…' : 'Initialize localnet'}
        </button>}
        {onOpenCreateModal && (
          <button className="outline" data-testid="open-create-pool" disabled={creatingPool || initializing} onClick={onOpenCreateModal}>
            Customize Pool ⚙
          </button>
        )}
        {onStart && <button className="primary" data-testid="create-pool" disabled={creatingPool || initializing} onClick={() => void onStart()}>
          {creatingPool ? 'Deploying on localnet…' : <>Start a pool <span>→</span></>}
        </button>}
      </div>
    </div>

    <div className="summary-grid">
      <article>
        <span className="summary-icon coral">◒</span>
        <div>
          <small>Across your pools</small>
          <strong>{totalBalance}</strong>
          <em>{onChainCount > 0 ? `${onChainCount} on-chain pool${onChainCount > 1 ? 's' : ''} on ${networkName}` : 'Available for your communities'}</em>
        </div>
      </article>
      <article>
        <span className="summary-icon lime">✓</span>
        <div>
          <small>Pool health</small>
          <strong>{pools.filter(p => p.chain.metrics?.isLocked).length} locked pools</strong>
          <em>{pools.filter(p => p.chain.metrics?.isClosing).length} closing</em>
        </div>
      </article>
      <article>
        <span className="summary-icon violet">◌</span>
        <div>
          <small>Governance</small>
          <strong>Proposals not loaded</strong>
          <em>Proposal view is not connected yet</em>
        </div>
      </article>
    </div>

    <div className="section-head">
      <div>
        <h2>Your pools</h2>
        <p>{onChainCount > 0 ? `${onChainCount} verified pool${onChainCount > 1 ? 's' : ''} active on Solana backend` : 'Communities you’re part of'}</p>
      </div>
      <div className="section-tools">
        <button className="refresh-btn" disabled={loadingPools} onClick={onRefresh} title="Query live state from chain backend">
          ↻ {loadingPools ? 'Updating…' : 'Refresh'}
        </button>
      </div>
    </div>

    {pools.length === 0 && <p data-testid="pool-empty-state">{loadingPools ? 'Loading pools…' : `No pools found on ${networkName}.${devMode ? ' Start a pool or switch networks to find one.' : ''}`}</p>}
    <div className="pool-grid">
      {pools.map(pool => (
        <article className="pool-card" key={pool.id} aria-label={pool.name}>
          <button className="pool-card-main" data-testid={`pool-${pool.id}`} onClick={() => onSelect(pool)}>
            <div className="pool-card-top">
              <b className={`pool-glyph large ${pool.accent}`}>{pool.icon}</b>
              <div style={{ display: 'flex', gap: '6px' }}>
                {pool.onChain && <span className="tag onchain">On-chain</span>}
                <span className={`tag ${pool.status === 'Contribution due' ? 'warning' : ''}`}>{pool.status}</span>
              </div>
            </div>
            <h3>{pool.name}</h3>
            <p>{pool.role} · {pool.funds} members</p>
            <div className="money">
              <div>
                <small>Pool balance</small>
                <strong>{pool.balance}</strong>
              </div>
              <span>→</span>
            </div>
            <div className="card-foot">
              <span>Cycle renewal <b>{pool.nextDate}</b></span>
              <span>{pool.proposals} proposals created</span>
            </div>
          </button>
          {pool.address && <div className="pool-card-address"><span className="pda-pill">PDA: <CopyAddress address={pool.address} label="pool address" short={4} /></span></div>}
          <div className="pool-card-shortcuts">
            <button className="text-button" onClick={() => onSelect(pool, 'proposals')}>Proposals <span aria-hidden="true">→</span></button>
            <button className="text-button" onClick={() => onSelect(pool, 'people')}>People <span aria-hidden="true">→</span></button>
          </div>
        </article>
      ))}
    </div>
  </section>
}

function Pool({
  activeTab,
  setActiveTab,
  networkName,
  pool,
  walletAddress,
  onInvite,
  onboarding,
  onRefreshPools,
}: {
  activeTab: PoolTab
  setActiveTab: (tab: PoolTab) => void
  networkName: string
  pool: PoolItem
  walletAddress?: string
  onInvite?: () => void
  onboarding: ReturnType<typeof useInvitations>
  onRefreshPools?: () => void
}) {
  const wallet = useWallet()

  return <section className="page pool-page">
    <header className="pool-header">
      <div className="pool-title">
        <b className={`pool-glyph hero-glyph ${pool.accent}`}>{pool.icon}</b>
        <div>
          {pool.onChain && <span className="tag onchain">On-chain ({networkName})</span>}
          <h1>{pool.name}</h1>
          <p>Cycle {pool.chain.currentCycle.toString()} · {pool.funds} members</p>
          {pool.address && <span className="pda-pill">PDA: <CopyAddress address={pool.address} label="pool address" short={6} /></span>}
        </div>
      </div>
      <div className="balance-panel">
        <p>Vault balance (USDC)</p>
        <strong>{pool.balance}</strong>
      </div>
    </header>

    <div className="tabs" role="group" aria-label="Pool sections">
      {poolTabs.map(([tab, label]) => (
        <button
          key={tab}
          className={activeTab === tab ? 'tab-active' : ''}
          aria-pressed={activeTab === tab}
          data-testid={`tab-${tab}`}
          onClick={() => setActiveTab(tab)}
        >{label}</button>
      ))}
    </div>

    <div className="pool-content">
      {activeTab === 'overview' && <PoolHealth pool={pool} />}

      {activeTab === 'proposals' && <GovernanceView key={pool.address} address={pool.chain.address} />}

      {activeTab === 'automations' && (
        <AutomationPanel
          key={JSON.stringify([wallet.endpoint, wallet.programId, wallet.walletMode, wallet.publicKey, pool.chain.address])}
          pool={pool.chain.address}
          canPropose={Boolean(pool.chain.metrics)}
          onViewProposals={() => setActiveTab('proposals')}
        />
      )}

      {activeTab === 'people' && (
        <PeopleView
          poolAddress={pool.chain.address}
          pool={pool}
          walletAddress={walletAddress}
          onRefreshPools={onRefreshPools}
        />
      )}

      {activeTab === 'treasury' && <TreasuryView pool={pool.chain} />}

      {activeTab === 'invites' && (
        <InviteTrackingCard
          poolAddress={pool.chain.address}
          onboarding={onboarding}
          onOpenInviteModal={onInvite}
        />
      )}

      {activeTab === 'rules' && <PoolRules pool={pool.chain} />}
    </div>
  </section>
}

function PoolHealth({ pool }: { pool: PoolItem }) {
  const { metrics, memberCount } = pool.chain
  const health = quorumHealth(metrics, memberCount)

  return <section className="pool-metrics" aria-labelledby="pool-health-heading">
    <div className="section-head compact"><h2 id="pool-health-heading">Quorum health</h2></div>
    {metrics.isClosing && <p className="pool-warning" role="status">Pool closing. New deposits and proposals are disabled by the contract.</p>}
    {!metrics.isClosing && metrics.isLocked && <p className="pool-warning" role="status">Pool locked. Quorum was missed at cycle evaluation, so spending and governance actions are restricted.</p>}
    {!metrics.isClosing && !metrics.isLocked && !health.satisfied && <p className="pool-warning" role="status">Funded participation is below quorum. The next cycle evaluation may lock the pool.</p>}
    {!metrics.isClosing && metrics.isLocked && health.cyclesUntilAutoClose !== null && <p className="pool-warning" role="status">Auto-close after {health.cyclesUntilAutoClose.toString()} more consecutive locked cycles.</p>}
    {(metrics.scanningWithdrawals || metrics.rolloverCursor) && <p role="status">Cycle rollover is in progress.</p>}
    <div className="pool-chain-grid">
      <div className="chain-spec"><small>Funded participation</small><strong>{metrics.fundedMemberCount} / {memberCount} ({(health.participationBps / 100).toFixed(2)}%)</strong></div>
      <div className="chain-spec"><small>Current quorum</small><strong>{health.satisfied ? 'Satisfied' : 'Below minimum'}</strong></div>
      <div className="chain-spec"><small>Lock status</small><strong>{metrics.isLocked ? 'Locked' : 'Unlocked'}</strong></div>
      <div className="chain-spec"><small>Consecutive locked cycles</small><strong>{metrics.lockedConsecutiveCycles.toString()}</strong></div>
    </div>
  </section>
}
