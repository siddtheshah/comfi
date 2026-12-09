import { CopyAddress, CopyAddressButton } from './CopyAddress'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Connection, PublicKey } from '@solana/web3.js'
import { useWallet } from './wallet'
import { requireAccountWallet } from './user-account'
import { checkPoolSetup, defaultPoolSetup, linkedUserAccounts, loadPoolSetup, poolSetupTransaction, savePoolSetup, type PoolSetupParams } from './pool-setup'

export function PoolAccountSetup({ onClose, onAccount, onCreated }: { onClose: () => void; onAccount: () => void; onCreated: (pool: string) => void }) {
  const wallet = useWallet()
  const [users, setUsers] = useState<string[]>([])
  const [user, setUser] = useState('')
  const [params, setParams] = useState<PoolSetupParams>({ ...defaultPoolSetup })
  const [checking, setChecking] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<ReturnType<typeof loadPoolSetup>>()
  const [storageKey, setStorageKey] = useState('')
  const alive = useRef(true), running = useRef(false)
  useEffect(() => {
    alive.current = true
    const load = async () => {
      const base = requireAccountWallet(wallet.network, wallet.endpoint, wallet.walletMode, wallet.publicKey)
      const connection = new Connection(wallet.endpoint, 'confirmed')
      const key = `comfi:pool-setup:v1:${await connection.getGenesisHash()}:${wallet.programId}:${base.toBase58()}`
      const raw = localStorage.getItem(key)
      const saved = raw ? loadPoolSetup(raw, base) : null
      if (alive.current) {
        setStorageKey(key)
        if (saved) {
          setPending(saved)
          setParams(saved.receipt.params)
          setUser(saved.receipt.user.toBase58())
        }
      }
      const found = await linkedUserAccounts(connection, base)
      if (alive.current) {
        setUsers(found)
        if (!saved && found.length === 1) setUser(found[0])
      }
    }
    void load().catch(value => { if (alive.current) setError(value instanceof Error ? value.message : String(value)) })
      .finally(() => { if (alive.current) setChecking(false) })
    return () => { alive.current = false }
  }, [wallet.network, wallet.endpoint, wallet.walletMode, wallet.publicKey, wallet.programId])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (running.current) return
    running.current = true; setBusy(true); setError('')
    try {
      const base = requireAccountWallet(wallet.network, wallet.endpoint, wallet.walletMode, wallet.publicKey)
      const connection = new Connection(wallet.endpoint, 'confirmed'), program = new PublicKey(wallet.programId)
      if (!storageKey) throw new Error('Pool setup storage is not ready.')

      let deployment = pending
      if (!deployment) {
        if (!user) throw new Error('Select a linked UserAccount before deploying.')
        const { transaction, ...receipt } = await poolSetupTransaction(connection, program, new PublicKey(user), base, { ...params })
        if (!alive.current) throw new Error('Wallet or network changed. Reopen pool setup.')
        // Save the receipt before broadcast so uncertain confirmation can be recovered.
        await wallet.sendTransaction(transaction, (signature, latest) => {
          const saved = { receipt, signature, expiry: latest.lastValidBlockHeight }
          localStorage.setItem(storageKey, savePoolSetup(receipt, signature, saved.expiry))
          deployment = saved
          if (alive.current) setPending(saved)
        })
        if (!deployment) throw new Error('The submitted deployment receipt is missing.')
      }

      if (!alive.current) return
      const { receipt, signature, expiry } = deployment
      const state = await checkPoolSetup(connection, program, receipt, signature, expiry)
      if (state === 'pending') throw new Error('The creation transaction could not be verified yet. Check again before starting another pool.')
      localStorage.removeItem(storageKey)
      if (state === 'retryable') {
        if (alive.current) {
          setPending(undefined)
          if (!users.includes(user)) setUser(users.length === 1 ? users[0] : '')
        }
        throw new Error('The previous transaction failed or expired without creating this pool. You can approve a new deployment.')
      }
      if (alive.current) onCreated(receipt.pool.toBase58())
    } catch (value) {
      if (alive.current) setError(value instanceof Error ? value.message : String(value))
    } finally { running.current = false; if (alive.current) setBusy(false) }
  }
  return <div className="wallet-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="account-pool-title">
    <div className="create-pool-modal-card account-pool-setup">
      <div className="wallet-modal-header"><h2 id="account-pool-title">Set up your pool</h2><button aria-label="Close pool setup" disabled={busy} onClick={onClose}>✕</button></div>
      <p>Create a pool with your linked wallet on Localnet.</p>
      {error && <p className="wallet-alert error" role="alert">{error}</p>}
      {checking ? <p role="status">Checking account links…</p> : users.length === 0 && !pending ? <div>
        <p>No active UserAccount link was found for this wallet.</p><button className="primary" onClick={onAccount}>Set up UserAccount</button>
      </div> : <form className="create-pool-form" onSubmit={event => { void submit(event) }}>
        <fieldset disabled={busy || Boolean(pending)}>
          <label className="field-label">UserAccount<select aria-label="UserAccount" required value={user} onChange={event => setUser(event.target.value)}><option value="">Select an account</option>{pending && !users.includes(user) && <option value={user}>{user}</option>}{users.map(address => <option key={address} value={address}>{address}</option>)}</select></label>
          <p className="field-hint">Your selected wallet signs, pays SOL fees and account rent, and funds the USDC deposit.</p>
          {user && <CopyAddressButton address={user} label="selected UserAccount address" />}
          {wallet.publicKey && <p><code className="pool-setup-address" data-testid="pool-setup-wallet">{wallet.publicKey}</code> <CopyAddressButton address={wallet.publicKey} label="setup wallet address" /></p>}
          <div className="form-grid-2">
            {([['minimumDeposit', 'Minimum deposit (USDC)'], ['obligation', 'Contribution per cycle (USDC)'], ['initialDeposit', 'Your initial deposit (USDC)']] as const).map(([key, label]) => <label key={key} className="field-label">{label}<input required inputMode="decimal" value={params[key]} onChange={event => setParams({ ...params, [key]: event.target.value })} /></label>)}
            <label className="field-label">Member capacity<input required type="number" min="2" max="500" value={params.memberCap} onChange={event => setParams({ ...params, memberCap: Number(event.target.value) })} /></label>
            <label className="field-label">Cycle duration (days)<input required type="number" min="1" max="365" value={params.cycleDays} onChange={event => setParams({ ...params, cycleDays: Number(event.target.value) })} /></label>
            <label className="field-label">Vote threshold (basis points)<input required type="number" min="5001" max="10000" value={params.voteThreshold} onChange={event => setParams({ ...params, voteThreshold: Number(event.target.value) })} /></label>
          </div>
        </fieldset>
        <div className="form-note">Payment: <strong>{params.initialDeposit} USDC</strong> to the pool vault, plus a <strong>1 USDC</strong> enrollment fee to the deployment treasury. SOL fees and rent are additional.</div>
        <p className="field-hint">New pools use invite-vouched admission, a minimum quorum of 1 member, and no automatic closure. Pool permissions stay with this wallet; switching wallets requires an existing Member account for that wallet.</p>
        {pending && <>
          <p className="field-hint">Expected pool: <CopyAddress address={pending.receipt.pool.toBase58()} label="expected pool address" />. Check the transaction before starting another deployment.</p>
          <p className="pool-setup-address">Transaction: {pending.signature}</p>
        </>}
        <div className="modal-actions-footer"><button type="button" className="ghost" disabled={busy} onClick={onClose}>Close</button><button className="primary" disabled={busy || (!pending && !user)} type="submit">{busy ? 'Verifying pool…' : pending ? 'Check deployment' : 'Approve and deploy pool'}</button></div>
      </form>}
    </div>
  </div>
}
