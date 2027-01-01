import { createContext, type PropsWithChildren, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Connection, Keypair, PublicKey, Transaction, type BlockhashWithExpiryBlockHeight } from '@solana/web3.js'
import { beginAppWallet, readAppWallet, walletStorageLock, type PendingWallet } from './app-setup'
import { authorizeProfileWallet, type Authenticator, type ProfileSetup } from './user-account'
import { ReserveReview, type Review } from './ReserveReview'
import { reviewAction } from './reserve-flow'
import { toBase58 } from './solana'
import { confirmWalletTransaction } from './transaction-confirmation'
import { checkRpcHealth, validateRpcEndpoint, type SolanaNetwork } from './network'
import { getDeployment, localnetTestDeployment, type AppDeployment } from './deployment'
import { getPhantomProvider, PhantomSession, type PhantomWindow } from './phantom-wallet'
import {
  getBackpackProvider,
  BackpackSession,
  type BackpackWindow,
  type BackpackRpcConfig,
  getBackpackRpcConfig,
} from './backpack-wallet'
import {
  exportKeypair,
  fetchDeploymentUsdcMint,
  fetchSolBalance,
  fetchUsdcBalance,
  getStoredWalletSecret,
  importKeypairFromSecret,
  requestSolAirdrop,
  storeWalletSecret,
} from './in-browser-wallet'

export type WalletMode = 'mock' | 'in-browser' | 'phantom' | 'backpack'

export type InBrowserWalletState = {
  keypair: Keypair | null
  publicKey: string | undefined
  loadError: string | null
  solBalance: number | null
  usdcBalance: string | null
  isLoadingBalance: boolean
  isAirdropping: boolean
  statusMessage: string | null
  errorMessage: string | null
  pending?: PendingWallet
  begin: (genesis: string, existing?: { profile: string; linkedWallet: string }) => Promise<string>
  finish: (address: string, profile: string) => Promise<void>
  importSecret: (secret: string) => Promise<void>
  exportSecretBase58: () => string
  exportSecretJson: () => string
  requestAirdrop: (solAmount?: number) => Promise<string>
  requestUsdcFaucet: (amount?: number) => Promise<void>
  refreshBalances: () => Promise<void>
  clearMessages: () => void
}

export type WalletState = {
  connected: boolean
  endpoint: string
  network: SolanaNetwork
  programId: string
  devMode: boolean
  useLocalnetApi: boolean
  networkHealth: { status: 'checking' | 'online' | 'offline'; error?: string }
  setNetwork: (network: SolanaNetwork) => void
  setRpcEndpoint: (endpoint: string) => void
  publicKey?: string
  connect: () => Promise<void>
  disconnect: () => Promise<void>
  isConnecting: boolean
  phantomAvailable: boolean
  backpackAvailable: boolean
  backpackRpcConfig: BackpackRpcConfig
  connectionError: string | null
  walletLabel: string
  walletMode: WalletMode
  setWalletMode: (mode: WalletMode) => void
  sendTransaction: (transaction: Transaction, onSubmission?: (signature: string, latest: BlockhashWithExpiryBlockHeight) => void) => Promise<string>
  authorizeProfile: (auth: Authenticator, setup: ProfileSetup, active: () => boolean) => ReturnType<typeof authorizeProfileWallet>
  inBrowserWallet: InBrowserWalletState
  mockWallet: {
    publicKey?: string
    endpoint: string
  }
}

const WalletContext = createContext<WalletState | undefined>(undefined)

function requireBrowserKeypair(keypair: Keypair | null): Keypair {
  if (!keypair) throw new Error('Recover the in-browser wallet before using it.')
  return keypair
}

function loadBrowserWallet() {
  try {
    return { ...readAppWallet(localStorage), loadError: null }
  } catch {
    return { keypair: null, pending: undefined, loadError: 'The in-browser wallet could not be opened from local storage.' }
  }
}

export function MockWalletProvider({ children, deployment }: PropsWithChildren<{ deployment: AppDeployment }>) {
  const { devMode, mockPublicKey } = deployment
  const [network, updateNetwork] = useState(deployment.initialNetwork)
  const [endpointOverrides, updateEndpoints] = useState<Partial<Record<SolanaNetwork, string>>>({})
  const configured = getDeployment(deployment, network)
  const programId = configured.programId
  const endpoint = endpointOverrides[network] ?? configured.endpoint
  const useLocalnetApi = import.meta.env.DEV && network === 'localnet' && endpoint === localnetTestDeployment(deployment)?.endpoint
  const [health, setHealth] = useState<{ endpoint: string; status: 'checking' | 'online' | 'offline'; error?: string }>({ endpoint, status: 'checking' })
  const networkHealth = health.endpoint === endpoint ? health : { status: 'checking' as const }
  const setNetwork = useCallback((value: SolanaNetwork) => {
    getDeployment(deployment, value)
    updateNetwork(value)
  }, [deployment])
  const setRpcEndpoint = useCallback((value: string) => {
    if (!devMode) throw new Error('RPC settings are available in development mode.')
    const validated = validateRpcEndpoint(value)
    updateEndpoints(previous => ({ ...previous, [network]: validated }))
  }, [devMode, network])

  useEffect(() => {
    const controller = new AbortController()
    const check = () => {
      void checkRpcHealth(endpoint, controller.signal).then(() => {
        if (!controller.signal.aborted) setHealth({ endpoint, status: 'online' })
      }, error => {
        if (!controller.signal.aborted) setHealth({ endpoint, status: 'offline', error: error instanceof Error ? error.message : String(error) })
      })
    }
    setHealth({ endpoint, status: 'checking' })
    check()
    const timer = setInterval(check, 30_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [endpoint])
  const [walletMode, updateWalletMode] = useState<WalletMode>(mockPublicKey ? 'mock' : 'phantom')
  const [connected, setConnected] = useState(Boolean(mockPublicKey))
  const [{ keypair, loadError, pending }, setBrowserWallet] = useState(loadBrowserWallet)
  const browserPublicKey = keypair?.publicKey.toBase58()

  const [phantomPublicKey, setPhantomPublicKey] = useState<string>()
  const [backpackPublicKey, setBackpackPublicKey] = useState<string>()
  const [isConnecting, setIsConnecting] = useState(false)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const connectionRevision = useRef(0)
  const phantomSession = useMemo(() => new PhantomSession(), [])
  const phantomProvider = getPhantomProvider(window as PhantomWindow)
  const backpackSession = useMemo(() => new BackpackSession(), [])
  const backpackProvider = getBackpackProvider(window as BackpackWindow)
  const backpackRpcConfig = useMemo(() => getBackpackRpcConfig(endpoint), [endpoint])

  useEffect(() => {
    if (walletMode !== 'phantom') return
    phantomSession.attach(phantomProvider, setPhantomPublicKey)
    return () => {
      connectionRevision.current++
      phantomSession.detach()
    }
  }, [walletMode, phantomProvider, phantomSession])

  useEffect(() => {
    if (walletMode !== 'backpack') return
    backpackSession.attach(backpackProvider, setBackpackPublicKey)
    return () => {
      connectionRevision.current++
      backpackSession.detach()
    }
  }, [walletMode, backpackProvider, backpackSession])

  const setWalletMode = useCallback((mode: WalletMode) => {
    if (mode === 'mock' && !mockPublicKey) throw new Error('The mock wallet is unavailable without a development test identity.')
    if (mode === walletMode) return
    connectionRevision.current++
    // Invalidate an extension approval immediately, before React runs effect cleanup.
    phantomSession.detach()
    backpackSession.detach()
    setPhantomPublicKey(undefined)
    setBackpackPublicKey(undefined)
    setConnectionError(null)
    setIsConnecting(false)
    if (mode === 'in-browser') setBrowserWallet(loadBrowserWallet())
    updateWalletMode(mode)
    setConnected(mode !== 'phantom' && mode !== 'backpack')
  }, [phantomSession, backpackSession, walletMode, mockPublicKey])

  const connect = useCallback(async () => {
    setConnectionError(null)
    if (walletMode === 'in-browser') requireBrowserKeypair(keypair)
    if (walletMode !== 'phantom' && walletMode !== 'backpack') {
      setConnected(true)
      return
    }
    const revision = ++connectionRevision.current
    setIsConnecting(true)
    try {
      if (walletMode === 'phantom') {
        await phantomSession.connect()
      } else if (walletMode === 'backpack') {
        await backpackSession.connect()
      }
    } catch (error: unknown) {
      if (revision === connectionRevision.current) setConnectionError(error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      if (revision === connectionRevision.current) setIsConnecting(false)
    }
  }, [walletMode, keypair, phantomSession, backpackSession])

  const disconnect = useCallback(async () => {
    setConnectionError(null)
    if (walletMode !== 'phantom' && walletMode !== 'backpack') {
      setConnected(false)
      return
    }
    const revision = ++connectionRevision.current
    try {
      if (walletMode === 'phantom') {
        await phantomSession.disconnect()
      } else if (walletMode === 'backpack') {
        await backpackSession.disconnect()
      }
    } catch (error: unknown) {
      if (revision === connectionRevision.current) setConnectionError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [walletMode, phantomSession, backpackSession])

  const [solBalance, setSolBalance] = useState<number | null>(null)
  const [usdcBalance, setUsdcBalance] = useState<string | null>(null)
  const [isLoadingBalance, setIsLoadingBalance] = useState(false)
  const [isAirdropping, setIsAirdropping] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const clearMessages = useCallback(() => {
    setStatusMessage(null)
    setErrorMessage(null)
  }, [])

  const source = useMemo(() => ({ endpoint, network, programId, browserPublicKey }), [endpoint, network, programId, browserPublicKey])
  const balanceSource = useRef(source)
  balanceSource.current = source
  const balanceRevision = useRef(0)
  const refreshBalances = useCallback(async () => {
    if (source !== balanceSource.current) return
    const pubkey = requireBrowserKeypair(keypair).publicKey.toBase58()
    const revision = ++balanceRevision.current
    setIsLoadingBalance(true)
    setErrorMessage(null)
    const connection = new Connection(source.endpoint, 'confirmed')
    const [sol, usdc] = await Promise.allSettled([
      fetchSolBalance(source.endpoint, pubkey),
      fetchDeploymentUsdcMint(connection, source.programId).then(mint => fetchUsdcBalance(source.endpoint, pubkey, mint)),
    ])
    if (source !== balanceSource.current || revision !== balanceRevision.current) return
    setSolBalance(sol.status === 'fulfilled' ? sol.value : null)
    setUsdcBalance(usdc.status === 'fulfilled' ? usdc.value : null)
    const errors = [sol, usdc]
      .filter(result => result.status === 'rejected')
      .map(({ reason }) => reason instanceof Error ? reason.message : String(reason))
    setErrorMessage(errors.length > 0 ? errors.join(' ') : null)
    setIsLoadingBalance(false)
  }, [source, keypair])

  const begin = useCallback(async (genesis: string, existing?: { profile: string; linkedWallet: string }) => {
    if (!devMode || network !== 'localnet') throw new Error('App wallet creation requires localnet.')
    const created = await navigator.locks.request(walletStorageLock, () => beginAppWallet(localStorage, genesis, existing))
    setBrowserWallet({ ...created, loadError: null })
    return created.keypair.publicKey.toBase58()
  }, [devMode, network])

  const finish = useCallback(async (address: string, profile: string) => {
    await navigator.locks.request(walletStorageLock, () => {
      const saved = readAppWallet(localStorage)
      if (saved.keypair?.publicKey.toBase58() !== address || saved.pending?.profile !== profile) {
        throw new Error('The pending wallet or profile changed. Reopen setup.')
      }
      storeWalletSecret(exportKeypair(saved.keypair).secretKeyBase58)
    })
    setBrowserWallet(loadBrowserWallet())
    if (walletMode === 'in-browser') setConnected(true)
  }, [walletMode])

  const importSecret = useCallback(async (input: string) => {
    clearMessages()
    if (!input || input.trim().length === 0) {
      throw new Error('Secret key input cannot be empty.')
    }
    const imported = importKeypairFromSecret(input)
    await navigator.locks.request(walletStorageLock, () => {
      // Another tab may have recovered an unreadable key since this modal opened.
      if (pending || (getStoredWalletSecret() !== null && (!loadError || !loadBrowserWallet().loadError))) {
        throw new Error('A wallet is already saved. Use a separate browser profile to restore another wallet.')
      }
      storeWalletSecret(exportKeypair(imported).secretKeyBase58)
    })
    setBrowserWallet({ keypair: imported, pending: undefined, loadError: null })
    setSolBalance(null)
    setUsdcBalance(null)
    setStatusMessage('Wallet imported successfully!')
  }, [clearMessages, pending, loadError])

  const exportSecretBase58 = useCallback(() => {
    return exportKeypair(requireBrowserKeypair(keypair)).secretKeyBase58
  }, [keypair])

  const exportSecretJson = useCallback(() => {
    return exportKeypair(requireBrowserKeypair(keypair)).secretKeyJson
  }, [keypair])

  const requestAirdrop = useCallback(async (solAmount = 1): Promise<string> => {
    if (pending) throw new Error('Finish wallet setup before funding.')
    if (!devMode) throw new Error('SOL airdrops are available in development mode.')
    const pubkey = requireBrowserKeypair(keypair).publicKey.toBase58()
    clearMessages()
    if (solAmount <= 0) {
      throw new Error('Airdrop amount must be greater than 0.')
    }
    setIsAirdropping(true)
    try {
      const sig = await requestSolAirdrop(endpoint, pubkey, solAmount)
      setStatusMessage(`Airdrop of ${solAmount} SOL requested! Tx: ${sig.slice(0, 10)}…`)
      setTimeout(() => { void refreshBalances() }, 1500)
      return sig
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      throw err
    } finally {
      setIsAirdropping(false)
    }
  }, [devMode, endpoint, keypair, clearMessages, refreshBalances, pending])

  const requestUsdcFaucet = useCallback(async (amount = 100): Promise<void> => {
    if (pending) throw new Error('Finish wallet setup before funding.')
    if (!useLocalnetApi) throw new Error('The test USDC faucet requires the configured localnet RPC.')
    const pubkey = requireBrowserKeypair(keypair).publicKey.toBase58()
    clearMessages()
    setIsAirdropping(true)
    try {
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) throw new Error('Faucet amount must be greater than 0 and at most 10000 USDC.')
      const res = await fetch('/__comfi/mock-wallet/fund-wallet', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ walletAddress: pubkey, amount }),
      })
      const result = await res.json() as { wallet?: string; signature?: string; error?: string }
      if (!res.ok || result.error || result.wallet !== pubkey || !result.signature) throw new Error(result.error ?? 'Test USDC funding was not confirmed for the selected wallet.')
      setStatusMessage(`Minted ${amount} test USDC to ${pubkey.slice(0, 4)}…${pubkey.slice(-4)} on localnet.`)
      setTimeout(() => { void refreshBalances() }, 1000)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      throw err
    } finally {
      setIsAirdropping(false)
    }
  }, [clearMessages, keypair, refreshBalances, useLocalnetApi, pending])

  useEffect(() => {
    setSolBalance(null)
    setUsdcBalance(null)
    setIsLoadingBalance(false)
    clearMessages()
  }, [source.endpoint, source.network, source.programId, clearMessages])

  useEffect(() => {
    if (walletMode === 'in-browser' && connected && browserPublicKey) {
      void refreshBalances()
    }
  }, [walletMode, connected, browserPublicKey, refreshBalances])

  const inBrowserWallet: InBrowserWalletState = useMemo(() => ({
    keypair,
    publicKey: browserPublicKey,
    loadError,
    solBalance,
    usdcBalance,
    isLoadingBalance,
    isAirdropping,
    statusMessage,
    errorMessage,
    begin, finish, pending,
    importSecret,
    exportSecretBase58,
    exportSecretJson,
    requestAirdrop,
    requestUsdcFaucet,
    refreshBalances,
    clearMessages,
  }), [
    keypair,
    browserPublicKey,
    loadError,
    solBalance,
    usdcBalance,
    isLoadingBalance,
    isAirdropping,
    statusMessage,
    errorMessage,
    begin, finish, pending,
    importSecret,
    exportSecretBase58,
    exportSecretJson,
    requestAirdrop,
    requestUsdcFaucet,
    refreshBalances,
    clearMessages,
  ])

  const activePublicKey = useMemo(() => {
    if (walletMode === 'phantom') return phantomPublicKey
    if (walletMode === 'backpack') return backpackPublicKey
    if (!connected) return undefined
    return walletMode === 'in-browser' ? (pending ? undefined : browserPublicKey) : mockPublicKey
  }, [connected, walletMode, browserPublicKey, pending, mockPublicKey, phantomPublicKey, backpackPublicKey])

  const [review, setReview] = useState<Review | null>(null)
  const reviewAbortRef = useRef<{ source: string; abort: () => void } | null>(null)
  const currentTransactionSource = `${network}:${programId}:${endpoint}:${activePublicKey ?? ''}:${walletMode}`
  const transactionSource = useRef('')
  transactionSource.current = currentTransactionSource

  useEffect(() => {
    if (reviewAbortRef.current && reviewAbortRef.current.source !== currentTransactionSource) {
      reviewAbortRef.current.abort()
    }
  }, [currentTransactionSource])

  const submit = useCallback(async (transaction: Transaction, onSubmission?: (signature: string, latest: BlockhashWithExpiryBlockHeight) => void, setup?: ProfileSetup): Promise<string> => {
    const payer = activePublicKey ?? (setup && pending && walletMode === 'in-browser' ? browserPublicKey : undefined)
    if (!payer) throw new Error('Connect a wallet before signing a transaction.')
    if (walletMode === 'mock') throw new Error('Select ComFi Wallet, Phantom or Backpack to sign governance transactions.')
    const source = currentTransactionSource
    const target = setup?.operation === 'link' ? setup.walletMode : undefined
    if (setup && (network !== 'localnet' || !devMode || setup.network !== network ||
      transaction.feePayer?.toBase58() !== payer ||
      (setup.operation === 'link' ? setup.linkedWallet : setup.wallet) !== payer)) {
      throw new Error('Profile transaction does not match the selected wallet.')
    }
    const connection = new Connection(endpoint, 'confirmed')
    const assertCurrent = () => {
      if (setup?.walletMode === 'in-browser' && pending) {
        const saved = readAppWallet(localStorage)
        if (saved.pending?.profile !== setup.profile || saved.keypair?.publicKey.toBase58() !== setup.wallet) throw new Error('Pending wallet setup changed.')
      }
      if (source !== transactionSource.current) throw new Error('Wallet or network changed during transaction approval. Retry on the selected network.')
    }
    const presentReview = (next: Review | null) => {
      reviewAbortRef.current = next ? { source, abort: () => next.resolve('cancel') } : null
      setReview(next && { ...next, setup })
    }
    return navigator.locks.request('comfi:wallet-review', { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Finish the pending wallet review first.')
      transaction.feePayer = new PublicKey(payer)
      const latest = await reviewAction(connection, transaction, network, presentReview, assertCurrent)
      assertCurrent()
      const expectedMessage = transaction.serializeMessage()
      let signed = transaction
      for (const mode of target ? [target, walletMode] : [walletMode]) {
        if (mode === 'in-browser') signed.partialSign(requireBrowserKeypair(keypair))
        else {
          const provider = mode === 'phantom' ? phantomProvider : backpackProvider
          if (!provider?.signTransaction) throw new Error('The selected extension cannot sign transactions.')
          signed = await provider.signTransaction(signed)
        }
        assertCurrent()
        if (!expectedMessage.equals(signed.serializeMessage())) throw new Error('Wallet changed the transaction message.')
      }
      const serialized = signed.serialize()
      if (!signed.signature) throw new Error('Wallet did not sign the transaction.')
      onSubmission?.(toBase58(signed.signature), latest)
      const signature = await connection.sendRawTransaction(serialized)
      if (signature !== toBase58(signed.signature)) throw new Error('RPC returned a different transaction signature.')
      await confirmWalletTransaction(connection, signature, latest)
      return signature
    })
  }, [activePublicKey, currentTransactionSource, browserPublicKey, pending, devMode, endpoint, walletMode, keypair, phantomProvider, backpackProvider, network, programId])

  const sendTransaction = useCallback<WalletState['sendTransaction']>((tx, onSubmission) =>
    submit(tx, onSubmission), [submit])

  const authorizeProfile = useCallback<WalletState['authorizeProfile']>((auth, request, active) => {
    const setup = { ...request }
    if (setup.network !== network || !devMode || network !== 'localnet') throw new Error('Profile setup requires the selected localnet.')
    return authorizeProfileWallet(new Connection(endpoint, 'confirmed'), auth, setup, tx => {
      if (!active()) throw new Error('Wallet or network changed. Retry with the selected base wallet.')
      return submit(tx, undefined, setup)
    })
  }, [submit, endpoint, devMode, network])

  const wallet = useMemo<WalletState>(() => ({
    connected: Boolean(activePublicKey),
    isConnecting,
    phantomAvailable: Boolean(phantomProvider),
    backpackAvailable: Boolean(backpackProvider),
    backpackRpcConfig,
    connectionError,
    walletLabel: walletMode === 'phantom'
      ? 'Phantom'
      : walletMode === 'backpack'
        ? 'Backpack'
        : walletMode === 'mock'
          ? 'Mock wallet'
          : 'ComFi Wallet',
    endpoint,
    network,
    programId,
    devMode,
    useLocalnetApi,
    networkHealth,
    setNetwork,
    setRpcEndpoint,
    publicKey: activePublicKey,
    connect,
    disconnect,
    walletMode,
    setWalletMode,
    inBrowserWallet,
    sendTransaction, authorizeProfile,
    mockWallet: {
      publicKey: mockPublicKey,
      endpoint,
    },
  }), [
    endpoint,
    network,
    programId,
    devMode,
    useLocalnetApi,
    networkHealth,
    setNetwork,
    setRpcEndpoint,
    activePublicKey,
    walletMode,
    inBrowserWallet,
    mockPublicKey,
    isConnecting,
    phantomProvider,
    backpackProvider,
    backpackRpcConfig,
    connectionError,
    connect,
    disconnect,
    setWalletMode,
    sendTransaction, authorizeProfile,
  ])

  return <WalletContext.Provider value={wallet}>{children}{review && <ReserveReview review={review} />}</WalletContext.Provider>
}

export function useWallet(): WalletState {
  const wallet = useContext(WalletContext)
  if (!wallet) throw new Error('useWallet must be used inside MockWalletProvider')
  return wallet
}
