import { WalletPassword, downloadWalletBackup } from './WalletPassword'
import { CopyAddress, CopyAddressButton } from './CopyAddress'
import { useEffect, useRef, useState } from 'react'
import { Connection, PublicKey } from '@solana/web3.js'
import { walletStorageLock } from './app-setup'
import { getPhantomProvider, phantomAddress, type PhantomWindow } from './phantom-wallet'
import { getBackpackProvider, backpackAddress, type BackpackWindow } from './backpack-wallet'
import { useWallet } from './wallet'
import {
  accountAddresses, accountChainContext, approvalExpiry, authenticator, bindCreationCredential, credentialStorageKey, type ProfileSetup,
  fetchUserAccount, hex, lookupUserAccount, newCredential, openCredential, parseCredentialBackup, parseCredentialRecord, profileTransaction,
  requireAccountNetwork, requireAccountWallet, sealCredential, sha256, type AccountState,
} from './user-account'

export function UserAccountPanel() {
  const wallet = useWallet()
  const password = useRef<() => string>(null)
  const app = wallet.inBrowserWallet
  const baseAddress = wallet.walletMode === 'in-browser' && app.pending ? app.publicKey : wallet.publicKey
  const [target, setTarget] = useState<{ mode: ProfileSetup['walletMode']; address: string }>()
  const [backedUp, setBackedUp] = useState(false)
  const [passcode, setPasscode] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [profile, setProfile] = useState('')
  const [storageKey, setStorageKey] = useState<string>()
  const [saved, setSaved] = useState(false)
  const [account, setAccount] = useState<AccountState | null>(null)
  const [canRecover, setCanRecover] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [signature, setSignature] = useState('')
  const alive = useRef(true)
  const operation = useRef(false)
  const connection = new Connection(wallet.endpoint, 'confirmed')

  useEffect(() => {
    alive.current = true
    const clearPasscode = () => { if (document.hidden) { setPasscode(''); setConfirmation('') } }
    document.addEventListener('visibilitychange', clearPasscode)
    const check = async () => {
      const base = requireAccountWallet(wallet.network, wallet.endpoint, wallet.walletMode, baseAddress)
      const key = await accountChainContext(new Connection(wallet.endpoint, 'confirmed'), base)
      const raw = localStorage.getItem(key)
      if (raw) parseCredentialRecord(raw)
      if (alive.current) { setAccount(null); setStorageKey(key); setSaved(Boolean(raw)) }
    }
    void check().catch(value => { if (alive.current) setError(value instanceof Error ? value.message : String(value)) })
      .finally(() => { if (alive.current) setChecking(false) })
    return () => { alive.current = false; document.removeEventListener('visibilitychange', clearPasscode) }
  }, [wallet.network, wallet.endpoint, wallet.walletMode, baseAddress])

  const logout = () => {
    if (operation.current || busy) return
    setAccount(null)
    setTarget(undefined)
    setPasscode('')
    setConfirmation('')
    setProfile('')
    setSignature('')
    setError('')
    setNotice('Logged out of UserAccount.')
  }

  const choose = async (mode: ProfileSetup['walletMode']) => {
    if (operation.current) return
    operation.current = true
    setBusy(true); setError(''); setNotice(''); setSignature(''); setTarget(undefined); setPasscode(''); setConfirmation('')
    try {
      let address: string
      if (mode === 'in-browser') {
        requireAccountNetwork(wallet.network, wallet.endpoint)
        const genesis = await connection.getGenesisHash()
        if (!alive.current) throw new Error('Wallet changed during setup.')
        const existing = account && baseAddress ? { profile: account.address, linkedWallet: baseAddress } : undefined
        if (app.pending && (app.pending.genesis !== genesis || app.pending.linkedWallet !== existing?.linkedWallet ||
          (existing && app.pending.profile !== existing.profile))) throw new Error('Resume setup with the original wallet, profile and localnet.')
        address = app.publicKey ?? (app.status === 'empty'
          ? await app.begin(password.current!(), genesis, existing)
          : await app.unlock(password.current!()))
        if (!alive.current) throw new Error('Wallet changed during setup.')
        if (!account) {
          if (app.publicKey && wallet.walletMode === mode && !app.pending) await wallet.connect()
          else wallet.setWalletMode(mode)
          return
        }
      } else if (mode === 'phantom') {
        const provider = getPhantomProvider(window as PhantomWindow)
        if (!provider?.signTransaction) throw new Error('Install Phantom to sign this link.')
        address = phantomAddress((await provider.connect()).publicKey)
      } else {
        const provider = getBackpackProvider(window as BackpackWindow)
        if (!provider?.signTransaction) throw new Error('Install Backpack to sign this link.')
        address = backpackAddress((await provider.connect())?.publicKey ?? provider.publicKey)
      }
      if (address === baseAddress) throw new Error('Choose a different wallet to link.')
      if (alive.current) setTarget({ mode, address })
    } catch (value) {
      if (alive.current) setError(value instanceof Error ? value.message : String(value))
    } finally {
      operation.current = false
      if (alive.current) setBusy(false)
    }
  }

  const run = async (action: 'load' | 'create' | 'recover' | 'update' | 'link') => {
    if (operation.current) return
    operation.current = true
    setBusy(true); setError(''); setNotice(''); setSignature('')
    const suppliedPasscode = passcode
    setPasscode(''); setConfirmation('')
    try {
      const base = requireAccountWallet(wallet.network, wallet.endpoint, wallet.walletMode, baseAddress)
      if (!storageKey) throw new Error('Account setup is not ready. Check the localnet connection.')
      if (!saved && suppliedPasscode !== confirmation) throw new Error('Passcodes do not match.')
      const genesis = await connection.getGenesisHash()
      if (storageKey !== credentialStorageKey(genesis, base)) throw new Error('Localnet changed. Reopen User account.')
      const raw = localStorage.getItem(storageKey)
      if (!raw && saved) throw new Error('Restore the saved credential before continuing.')
      if (!raw && action !== 'create') throw new Error('Create a UserAccount first.')
      const record = raw === null ? undefined : parseCredentialRecord(raw)
      let credential = record ? await openCredential(record, suppliedPasscode, storageKey) : await newCredential(base)
      let auth = await authenticator(credential)
      const lookup = auth.creationNonce ? await fetchUserAccount(connection, auth, base) : await lookupUserAccount(connection, auth, base)
      const oldIdConflict = lookup === 'link-mismatch'
      let current = oldIdConflict ? null : lookup
      if (!alive.current) throw new Error('Wallet or network changed. Retry with the selected base wallet.')
      const legacy = !auth.creationNonce && !current ? record : undefined
      if (legacy && action !== 'recover') {
        setCanRecover(true)
        setAccount(null)
        setNotice(oldIdConflict
          ? 'The old UserAccount ID is occupied and its links do not match the saved credential. Enter your passcode and choose Recover with saved key to create a bound address.'
          : 'This credential uses the old creation format. Enter your passcode and choose Recover with saved key to use a bound address.')
        return
      }
      if (legacy) {
        credential = await bindCreationCredential(credential, base)
        auth = await authenticator(credential)
        current = await fetchUserAccount(connection, auth, base)
      }
      const intended = (await accountAddresses(auth, base)).user.toBase58()
      if (account && current?.address !== account.address) throw new Error('The loaded profile changed. Reopen User account.')
      const appTarget = action === 'link' ? target?.mode === 'in-browser' : wallet.walletMode === 'in-browser'
      if (appTarget && app.pending && !backedUp) throw new Error('Back up the wallet key before continuing.')
      const encrypted = !record || legacy ? await sealCredential(credential, suppliedPasscode, storageKey) : undefined
      await navigator.locks.request(walletStorageLock, async () => {
        if (!alive.current) throw new Error('Wallet or network changed. Retry with the selected base wallet.')
        if (localStorage.getItem(storageKey) !== raw) throw new Error('The saved credential changed in another tab. Reopen User account.')
        // Save before signing so uncertain submissions can be retried at the same address.
        if (encrypted) {
          localStorage.setItem(storageKey, JSON.stringify(legacy ? { ...encrypted, legacy } : encrypted))
          setSaved(true)
        }
        if (appTarget && app.pending) {
          await app.bind(app.publicKey!, genesis, intended, action === 'link' ? baseAddress : undefined)
        }
      })
      if (!alive.current) return
      setCanRecover(false)
      setAccount(current)
      if (action === 'load' && !(current && appTarget && app.pending)) {
        setNotice(current ? 'Account loaded. Enter your passcode again to authorize a profile update.' : 'Credential saved; creation has not been confirmed. You can retry creation.')
        return
      }
      if (action !== 'update') {
        if (action === 'link' && (!current || !target)) throw new Error('Load your profile and choose a wallet first.')
        const mode = action === 'link' ? target!.mode : wallet.walletMode
        if (mode === 'mock') throw new Error('Select a signing wallet.')
        const setup: ProfileSetup = {
          network: wallet.network, profile: intended, wallet: action === 'link' ? target!.address : base.toBase58(),
          ...(action === 'link' ? { operation: 'link', linkedWallet: base.toBase58() } as const : { operation: 'create' } as const),
          ...(mode === 'in-browser' ? { walletMode: mode, consent: 'create-app-wallet' } as const : { walletMode: mode, consent: 'link-external' } as const),
        }
        const result = await wallet.authorizeProfile(auth, setup, () => alive.current)
        if (!alive.current) return
        // A newly linked address can unlock the same local profile. Preserve
        // any unrelated credential already stored for this wallet.
        if (action === 'link') {
          const key = credentialStorageKey(genesis, new PublicKey(setup.wallet))
          if (localStorage.getItem(key) === null) {
            const encrypted = await sealCredential(credential, suppliedPasscode, key)
            if (!alive.current) return
            await navigator.locks.request(walletStorageLock, () => {
              if (alive.current && localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(encrypted))
            })
          }
        }
        if (!alive.current) return
        if (appTarget && app.pending) await app.finish(setup.wallet, intended)
        setAccount(result.account)
        setSignature(result.signature ?? '')
        setTarget(undefined)
        setNotice(action === 'link' ? 'Wallet link verified on localnet. Switch wallets to use the linked address.' : 'UserAccount created and verified on localnet.')
        return
      }
      if (!current) throw new Error('Create the UserAccount before updating its profile.')
      if (!profile.trim() || new TextEncoder().encode(profile).length > 256) throw new Error('Enter a profile label of 1–256 UTF-8 bytes.')
      const reference = await sha256(new TextEncoder().encode(profile))
      const expires = await approvalExpiry(connection)
      const transaction = await profileTransaction(auth, base, current, reference, expires)
      if (!alive.current) throw new Error('Wallet or network changed. Retry with the selected base wallet.')
      setNotice('Approve the transaction with your base wallet…')
      const txSignature = await wallet.sendTransaction(transaction)
      if (!alive.current) return
      setSignature(txSignature)
      setNotice('Transaction confirmed. Verifying account state…')
      const updated = await fetchUserAccount(connection, auth, base)
      if (!updated || updated.profileReference !== hex(reference) || updated.nextSequence !== current.nextSequence + 1n) throw new Error('Transaction confirmed but account readback does not match. Reload the account before retrying.')
      const { user } = await accountAddresses(auth, base)
      if (updated.address !== user.toBase58()) throw new Error('Confirmed account address does not match the saved credential.')
      if (alive.current) {
        setAccount(updated)
        setNotice('Profile reference updated and verified on localnet.')
        setProfile('')
      }
    } catch (value) {
      if (alive.current) { setError(value instanceof Error ? value.message : String(value)); setNotice('') }
    } finally {
      operation.current = false
      if (alive.current) setBusy(false)
    }
  }

  const backup = () => {
    try {
      const raw = storageKey && localStorage.getItem(storageKey)
      if (!raw) throw new Error('No account credential is saved.')
      parseCredentialRecord(raw)
      const url = URL.createObjectURL(new Blob([JSON.stringify({ storageKey, credential: JSON.parse(raw) }, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a'); link.href = url; link.download = 'comfi-account-encrypted-backup.json'; link.click()
      URL.revokeObjectURL(url)
    } catch (value) { setError(value instanceof Error ? value.message : String(value)) }
  }

  const restore = async (file: File) => {
    if (!storageKey || operation.current) return
    operation.current = true; setBusy(true); setError('')
    try {
      if (file.size > 16_384) throw new Error('Account backup is too large.')
      const record = parseCredentialBackup(await file.text(), storageKey)
      await navigator.locks.request(walletStorageLock, () => {
        if (!alive.current) throw new Error('Wallet or network changed. Reopen User account.')
        if (localStorage.getItem(storageKey) !== null) throw new Error('An account credential is already saved. Nothing was overwritten.')
        localStorage.setItem(storageKey, JSON.stringify(record))
      })
      setSaved(true); setPasscode(''); setConfirmation('')
      setNotice('Encrypted backup restored. Enter its passcode and load your account.')
    } catch (value) { if (alive.current) setError(value instanceof Error ? value.message : String(value)) }
    finally { operation.current = false; if (alive.current) setBusy(false) }
  }

  useEffect(() => {
    if (target?.mode === 'in-browser' && target.address !== app.publicKey) {
      setTarget(undefined)
      setBackedUp(false)
      setPasscode('')
      setError('Wallet locked or changed. Unlock it again.')
    }
  }, [target, app.publicKey])

  const needsBackup = app.pending && (wallet.walletMode === 'in-browser' || target?.mode === 'in-browser')
  const walletAccess = !app.publicKey && !app.loadError &&
    <WalletPassword read={password} unlock={app.status === 'locked'} />
  const walletAction = app.status === 'empty' ? 'Create ComFi wallet' : app.status === 'legacy' ? 'Encrypt ComFi wallet' : 'Unlock ComFi wallet'

  return <section className="page user-account-page" aria-labelledby="user-account-title">
    <p className="eyebrow">Your ComFi identity</p>
    <h1 id="user-account-title">User account</h1>
    <p>Localnet only. Create a profile with your wallet and browser passcode, or load an existing profile to add another wallet. Pool actions stay separate.</p>
    <div className="user-account-grid">
      <div className="form-card">
        <h2>{target ? 'Link a wallet' : account ? 'Update your profile' : saved ? 'Your saved account' : 'Create a UserAccount'}</h2>
        <p className="account-base">Base wallet: {baseAddress ? <CopyAddress address={baseAddress} label="base wallet address" /> : 'Disconnected'}</p>
        {wallet.network === 'localnet' && (!baseAddress || wallet.walletMode === 'mock') && <>
          <p className="form-note">Connect Phantom or Backpack in the wallet manager, or start a ComFi wallet with a new profile here.</p>
          {walletAccess}
          <button className="primary" disabled={busy || Boolean(app.loadError)} onClick={() => void choose('in-browser')}>{app.publicKey ? 'Use ComFi base wallet' : walletAction}</button>
        </>}
        {!target && app.pending?.linkedWallet && <p className="account-base">Resume with the original base wallet <code>{app.pending.linkedWallet}</code>. Load its profile and select the ComFi wallet.</p>}
        {account && !target && <div className="account-actions">
          {wallet.walletMode !== 'in-browser' && walletAccess}
          {wallet.walletMode !== 'in-browser' && <button disabled={busy || Boolean(app.loadError)} className="ghost" onClick={() => void choose('in-browser')}>{app.pending ? 'Resume ComFi wallet' : app.publicKey ? 'Link ComFi wallet' : walletAction}</button>}
          {wallet.walletMode !== 'phantom' && <button disabled={busy} className="ghost" onClick={() => void choose('phantom')}>Link Phantom</button>}
          {wallet.walletMode !== 'backpack' && <button disabled={busy} className="ghost" onClick={() => void choose('backpack')}>Link Backpack</button>}
        </div>}
        {target && <p className="account-base">New wallet <code>{target.address}</code></p>}
        {needsBackup && backedUp && <p className="form-note">Keep your key offline. Download the encrypted profile backup separately once it is available.</p>}
        {needsBackup && !backedUp && <>
          <p className="form-note">Save your encrypted wallet backup before funding. Keep it offline and separate from your password and profile backup.</p>
          <button type="button" className="ghost" onClick={() => void downloadWalletBackup(app.backup).then(
            () => setBackedUp(true), error => setError(error.message))}>Download wallet key</button>
        </>}
        {baseAddress && wallet.walletMode !== 'mock' && !(wallet.walletMode === 'in-browser' && app.pending?.linkedWallet) && <form onSubmit={event => { event.preventDefault(); void run(target ? 'link' : account ? 'update' : canRecover ? 'recover' : 'create') }}>
          {account && !target && <label>Profile label
            <input value={profile} onChange={event => setProfile(event.target.value)} placeholder="e.g. My first ComFi profile" disabled={busy} required />
          </label>}
          <label>Browser passcode
            <input type="password" autoComplete={saved ? 'current-password' : 'new-password'} minLength={8} maxLength={128}
              value={passcode} onChange={event => setPasscode(event.target.value)} disabled={busy} required />
          </label>
          {!saved && <label>Confirm passcode
            <input type="password" autoComplete="new-password" minLength={8} maxLength={128}
              value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={busy} required />
          </label>}
          <p className="form-note">Use at least 8 characters. Your passcode encrypts a separate authenticator key in this browser and is required for every account transaction. Keep your passcode and encrypted backup; there is no passcode reset yet.</p>
          <div className="account-actions">
            <button className="primary" type="submit" disabled={busy || checking || !storageKey || Boolean(needsBackup && !backedUp)}>
              {busy ? 'Working…' : target ? 'Review wallet link' : account ? 'Send test update' : canRecover ? 'Recover with saved key' : saved ? 'Create or recover account' : 'Create UserAccount'}
            </button>
            {saved && !account && <button className="ghost" type="button" onClick={() => void run('load')} disabled={busy || !storageKey || !passcode}>Load account</button>}
            {target && <button className="ghost" type="button" onClick={() => { setTarget(undefined); setPasscode('') }} disabled={busy}>Cancel link</button>}
            {account && <button className="ghost" type="button" onClick={logout} disabled={busy}>Log out</button>}
          </div>
        </form>}
        {checking && <p role="status">Checking the localnet account program…</p>}
        {error && <p className="account-error" role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
      </div>
      <aside className="form-card account-details">
        <h2>Account details</h2>
        {account ? <dl>
          <dt>UserAccount address</dt><dd><code data-testid="user-account-address">{account.address}</code> <CopyAddressButton address={account.address} label="UserAccount address" /></dd>
          <dt>Next approval sequence</dt><dd data-testid="user-account-sequence">{account.nextSequence.toString()}</dd>
          <dt>Profile reference</dt><dd data-testid="user-account-profile">{account.profileReference}</dd>
        </dl> : <p>{saved ? 'Enter your passcode and load the saved account to see its on-chain state.' : 'Your account address will appear after creation is confirmed.'}</p>}
        {signature && <><h3>Confirmed transaction</h3><code data-testid="user-account-signature">{signature}</code></>}
        {saved && <button className="ghost" onClick={backup}>Download encrypted backup</button>}
        {!saved && storageKey && <label>Restore encrypted backup
          <input type="file" accept="application/json,.json" disabled={busy} onChange={event => {
            const file = event.target.files?.[0]; event.target.value = ''; if (file) void restore(file)
          }} />
        </label>}
        <p className="account-explainer">The test update writes the SHA-256 hash of your profile label to the account’s profile reference. Your passcode and authenticator private key stay in the browser.</p>
        <p className="account-explainer">This is a localnet browser authenticator for testing, not a hardware passkey. The base wallet pays SOL fees and account rent. Pool integration is a separate step.</p>
      </aside>
    </div>
  </section>
}
