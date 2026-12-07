import { useEffect, useRef, useState } from 'react'
import { Connection, PublicKey, Transaction } from '@solana/web3.js'
import { automationDeployers, sampleAutomations, type AutomationDraft } from './automation-deployers'
import {
  authorAutomation, fetchAutomationAttachments, fetchAutomationManifest, fetchPublishedAutomations,
  prepareAutomationPublication, searchAutomations, type AutomationManifest,
} from './automation-chain'
import { buildGovernanceTransaction, fetchGovernance } from './governance'
import { useWallet } from './wallet'

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function DeployerDetails({ typeId }: { typeId: string }) {
  const metadata = automationDeployers.getMetadata(typeId)
  return metadata ? <div className="automation-deployer">
    <h3>Deployer details</h3>
    <dl>
      <dt>Deployer</dt><dd>{metadata.label}</dd>
      <dt>Type provider</dt><dd>{metadata.provider}</dd>
    </dl>
    <p>{metadata.description}</p>
  </div> : <p>Deployer metadata is unavailable for this type.</p>
}

function ManifestContents({ manifest }: { manifest: AutomationManifest }) {
  return <div className="automation-manifest">
    <strong>{manifest.title}</strong>
    <p>{manifest.description}</p>
    <dl>
      <dt>Type</dt><dd>{manifest.typeId}</dd>
      <dt>Publisher</dt><dd>{manifest.publisher}</dd>
      <dt>Manifest</dt><dd>{manifest.address}</dd>
    </dl>
    <DeployerDetails typeId={manifest.typeId} />
    <pre>{manifest.configJson}</pre>
  </div>
}

export function useAutomationManifest(address?: string) {
  const { endpoint, programId } = useWallet()
  const source = address ? `${endpoint}:${programId}:${address}` : null
  const [result, setResult] = useState<{ source: string; manifest?: AutomationManifest; error?: string } | null>(null)
  useEffect(() => {
    if (!source || !address) return
    let current = true
    void fetchAutomationManifest(new Connection(endpoint, 'confirmed'), new PublicKey(programId), new PublicKey(address))
      .then(manifest => {
        if (current) setResult(manifest ? { source, manifest } : { source, error: 'Manifest is missing from the selected network.' })
      }, error => {
        if (current) setResult({ source, error: errorMessage(error) })
      })
    return () => { current = false }
  }, [address, endpoint, programId, source])
  return source && result?.source === source ? result : null
}

export function AutomationManifestDetails({ result }: { result: ReturnType<typeof useAutomationManifest> }) {
  if (result?.manifest) return <ManifestContents manifest={result.manifest} />
  return <p role={result?.error ? 'alert' : 'status'}>{result?.error ?? 'Loading automation manifest…'}</p>
}

export function AutomationProposalDetails({ address }: { address: string }) {
  return <AutomationManifestDetails result={useAutomationManifest(address)} />
}

export function AutomationPanel({ pool, canPropose, onViewProposals }: { pool: string; canPropose: boolean; onViewProposals: () => void }) {
  const wallet = useWallet()
  const [mode, setMode] = useState<'catalog' | 'draft'>('catalog')
  const [catalog, setCatalog] = useState<AutomationManifest[]>([])
  const [attachments, setAttachments] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [selectedAddress, setSelectedAddress] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [typeId, setTypeId] = useState(sampleAutomations[0].typeId)
  const [prompt, setPrompt] = useState('')
  const [draftSource, setDraftSource] = useState('')
  const [draft, setDraft] = useState<AutomationDraft | null>(null)
  const alive = useRef(false)
  const draftRequest = useRef<AbortController | null>(null)
  const actionInFlight = useRef(false)
  const canSign = wallet.connected && wallet.walletMode !== 'mock'
  const results = searchAutomations(catalog, query)
  const selected = results.find(item => item.address === selectedAddress)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      draftRequest.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (mode !== 'catalog') return
    let current = true
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const program = new PublicKey(wallet.programId)
    const poolAddress = new PublicKey(pool)
    setLoading(true)
    setLoadError('')
    void Promise.all([
      fetchPublishedAutomations(connection, program),
      fetchAutomationAttachments(connection, program, poolAddress),
    ]).then(([items, attached]) => {
      if (current) { setCatalog(items); setAttachments(attached) }
    }, failure => {
      if (current) { setCatalog([]); setAttachments([]); setLoadError(errorMessage(failure)) }
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [mode, wallet.endpoint, wallet.programId, pool, refresh])

  const run = async (action: () => Promise<void>) => {
    if (actionInFlight.current) return
    actionInFlight.current = true
    setWorking(true)
    setError('')
    setStatus('')
    setSubmitted(false)
    try {
      await action()
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure))
    } finally {
      actionInFlight.current = false
      if (alive.current) setWorking(false)
    }
  }

  function selectMode(nextMode: typeof mode) {
    if (nextMode === mode) return
    setMode(nextMode)
    setError('')
    if (!submitted) setStatus('')
  }

  function setReviewed(input: unknown) {
    const prepared = automationDeployers.prepare(input)
    setDraft(prepared)
    setDraftSource(JSON.stringify(prepared, null, 2))
    setTypeId(prepared.typeId)
    setStatus('Draft validated. Review the configuration before signing.')
  }

  function generate() {
    void run(async () => {
      setDraft(null)
      const controller = new AbortController()
      draftRequest.current = controller
      try {
        const result = await authorAutomation(typeId, prompt, controller.signal)
        if (alive.current) setReviewed(result)
      } finally {
        draftRequest.current = null
      }
    })
  }

  async function submit(choice: { manifest: AutomationManifest } | { draft: AutomationDraft; listed: boolean }) {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const program = new PublicKey(wallet.programId)
    const signer = new PublicKey(wallet.publicKey)
    const transaction = new Transaction()
    const publishOnly = 'draft' in choice && choice.listed
    if (!publishOnly && !canPropose) throw new Error('Attachment proposals are unavailable for this pool layout.')
    let address: PublicKey
    if ('manifest' in choice) {
      address = new PublicKey(choice.manifest.address)
      const manifest = await fetchAutomationManifest(connection, program, address)
      if (!manifest?.listed) throw new Error('The selected automation is unavailable in the published catalog.')
    } else {
      const publication = await prepareAutomationPublication(program, signer, choice.draft, choice.listed)
      address = publication.address
      const existing = await fetchAutomationManifest(connection, program, address)
      if (existing && !publication.matches(existing)) throw new Error('Automation address is occupied by a different manifest.')
      if (!existing) transaction.add(publication.instruction)
      else if (publishOnly) {
        setStatus(`Already published at ${address.toBase58()}.`)
        return
      }
    }

    if (!publishOnly) {
      const [snapshot, attached] = await Promise.all([
        fetchGovernance(connection, wallet.programId, pool),
        fetchAutomationAttachments(connection, program, new PublicKey(pool)),
      ])
      if (attached.includes(address.toBase58())) throw new Error('This automation is already attached to the pool.')
      if (snapshot.proposals.some(p => p.action.kind === 'AttachAutomation' && p.action.manifest === address.toBase58() && p.state !== 'Rejected')) {
        throw new Error('This pool already has a proposal for the automation.')
      }
      transaction.add(buildGovernanceTransaction(wallet.programId, wallet.publicKey, snapshot, {
        kind: 'create', action: { kind: 'AttachAutomation', manifest: address.toBase58() },
      }))
    }
    if (!alive.current) throw new Error('Wallet, network, or pool changed before signing.')
    const signature = await wallet.sendTransaction(transaction)
    if (!alive.current) return
    if (publishOnly) {
      setMode('catalog')
      setQuery('')
      setSelectedAddress(address.toBase58())
      setStatus(`Published automation. Confirmed transaction ${signature}`)
      setRefresh(value => value + 1)
    } else {
      setStatus(`Automation attachment proposal submitted. Confirmed transaction ${signature}`)
      setSubmitted(true)
    }
  }

  return <section className="automation-panel" aria-label="Pool automations">
    <div className="section-head compact">
      <h2>Pool automations</h2>
      <div className="governance-actions">
        <button type="button" className="outline" aria-pressed={mode === 'catalog'} disabled={working} onClick={() => selectMode('catalog')}>Published automations</button>
        <button type="button" className="outline" aria-pressed={mode === 'draft'} disabled={working} onClick={() => selectMode('draft')}>Write or attach a draft</button>
      </div>
    </div>
    {mode === 'catalog' && <div className="automation-form">
      <label>Search published automations<input type="search" value={query} onChange={event => { setQuery(event.target.value); setSelectedAddress('') }} /></label>
      {loading && <p role="status">Loading published automations…</p>}
      {loadError && <p role="alert">{loadError} <button type="button" className="outline" onClick={() => setRefresh(value => value + 1)}>Retry</button></p>}
      {!loading && !loadError && <>
        {results.length ? <label>Choose an automation<select value={selected?.address ?? ''} disabled={working} onChange={event => setSelectedAddress(event.target.value)}>
          <option value="">Select an automation</option>
          {results.map(item => <option value={item.address} key={item.address}>{item.title} · {item.typeId} · {item.address.slice(0, 8)}{attachments.includes(item.address) ? ' · Attached' : ''}</option>)}
        </select></label> : <p>{query.trim() ? 'No published automations match your search.' : 'No automations have been published on this network.'}</p>}
        {selected && <>
          <ManifestContents manifest={selected} />
          {attachments.includes(selected.address) ? <p>Attached to this pool</p> : <button type="button" className="primary" disabled={!canSign || !canPropose || working} onClick={() => void run(() => submit({ manifest: selected }))}>Propose attachment</button>}
        </>}
      </>}
    </div>}
    {mode === 'draft' && <div className="automation-form">
      <form onSubmit={event => { event.preventDefault(); generate() }}>
        <label>Automation type<select value={typeId} disabled={working} onChange={event => setTypeId(event.target.value)}>
          {automationDeployers.types().map(type => <option key={type.typeId} value={type.typeId}>{type.getMetadata().label}</option>)}
        </select></label>
        <label>Describe the automation<textarea required maxLength={2000} value={prompt} disabled={working} onChange={event => setPrompt(event.target.value)} /></label>
        <button className="outline" disabled={working}>Write with AI</button>
      </form>
      <div className="governance-actions">
        {sampleAutomations.map(sample => <button type="button" className="outline" key={sample.typeId} disabled={working} onClick={() => void run(async () => setReviewed(sample))}>Use sample · {sample.title}</button>)}
      </div>
      <label>Attach a JSON manifest<input type="file" accept=".json,application/json" disabled={working} onChange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file) void run(async () => {
          setDraft(null)
          setDraftSource('')
          if (file.size > 16_384) throw new Error('Automation JSON file is too large.')
          const contents = JSON.parse(await file.text())
          if (alive.current) setReviewed(contents)
        })
      }} /></label>
      <label>Manifest JSON<textarea rows={9} spellCheck={false} disabled={working} value={draftSource} onChange={event => { setDraftSource(event.target.value); setDraft(null); if (!submitted) setStatus(''); setError('') }} /></label>
      <button type="button" className="outline" disabled={working || !draftSource.trim()} onClick={() => void run(async () => setReviewed(JSON.parse(draftSource)))}>Validate draft</button>
      {draft && <>
        <DeployerDetails typeId={draft.typeId} />
        <p>Proposing submits this manifest on-chain as an unlisted draft. Publishing makes it searchable. Both actions record the contents publicly.</p>
        <div className="governance-actions">
          <button type="button" className="primary" disabled={!canSign || !canPropose || working} onClick={() => void run(() => submit({ draft, listed: false }))}>Propose draft attachment</button>
          <button type="button" className="outline" disabled={!canSign || working} onClick={() => void run(() => submit({ draft, listed: true }))}>Publish to catalog</button>
        </div>
      </>}
    </div>}
    {!canPropose && <p>Attachment proposals are unavailable for this pool layout.</p>}
    {!canSign && <p>Connect ComFi Wallet, Phantom, or Backpack to publish or propose an attachment.</p>}
    {working && <p role="status">Working on your automation request…</p>}
    {status && <p role="status" className="transaction-result">{status}</p>}
    {submitted && <button type="button" className="outline" onClick={onViewProposals}>View proposals</button>}
    {error && <p role="alert" className="pool-error">{error}</p>}
  </section>
}
