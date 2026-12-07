import { CopyAddress } from './CopyAddress'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Connection, PublicKey, Transaction } from '@solana/web3.js'
import automationSkillUrl from '../../../skills/comfi-automation/SKILL.md?url&no-inline'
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
      <dt>Publisher</dt><dd><CopyAddress address={manifest.publisher} label="publisher address" /></dd>
      <dt>Manifest</dt><dd><CopyAddress address={manifest.address} label="manifest address" /></dd>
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

function useAutomationAction() {
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ReactNode>('')
  const alive = useRef(false)
  const actionInFlight = useRef(false)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const run = async (action: () => Promise<void>) => {
    if (actionInFlight.current) return
    actionInFlight.current = true
    setWorking(true)
    setError('')
    setStatus('')
    try {
      await action()
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure))
    } finally {
      actionInFlight.current = false
      if (alive.current) setWorking(false)
    }
  }

  return { working, error, setError, status, setStatus, alive, run }
}

export function AutomationPanel({ pool, canPropose, onViewProposals }: { pool: string; canPropose: boolean; onViewProposals: () => void }) {
  const wallet = useWallet()
  const [catalog, setCatalog] = useState<AutomationManifest[]>([])
  const [attachments, setAttachments] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [selectedAddress, setSelectedAddress] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const { working, error, status, setStatus, alive, run } = useAutomationAction()
  const canSign = wallet.connected && wallet.walletMode !== 'mock'
  const results = searchAutomations(catalog, query)
  const selected = results.find(item => item.address === selectedAddress)

  useEffect(() => {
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
  }, [wallet.endpoint, wallet.programId, pool, refresh])

  async function proposeAttachment(choice: AutomationManifest) {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    if (!canPropose) throw new Error('Attachment proposals are unavailable for this pool layout.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const program = new PublicKey(wallet.programId)
    const [manifest, snapshot, attached] = await Promise.all([
      fetchAutomationManifest(connection, program, new PublicKey(choice.address)),
      fetchGovernance(connection, wallet.programId, pool),
      fetchAutomationAttachments(connection, program, new PublicKey(pool)),
    ])
    if (!manifest?.listed) throw new Error('The selected automation is unavailable in the published catalog.')
    if (attached.includes(choice.address)) throw new Error('This automation is already attached to the pool.')
    if (snapshot.proposals.some(p => p.action.kind === 'AttachAutomation' && p.action.manifest === choice.address && p.state !== 'Rejected')) {
      throw new Error('This pool already has a proposal for the automation.')
    }
    const transaction = new Transaction().add(buildGovernanceTransaction(wallet.programId, wallet.publicKey, snapshot, {
      kind: 'create', action: { kind: 'AttachAutomation', manifest: choice.address },
    }))
    if (!alive.current) throw new Error('Wallet, network, or pool changed before signing.')
    const signature = await wallet.sendTransaction(transaction)
    if (alive.current) setStatus(`Automation attachment proposal submitted. Confirmed transaction ${signature}`)
  }

  return <section className="automation-panel" aria-label="Pool automations">
    <div className="section-head compact"><h2>Pool automations</h2></div>
    <div className="automation-form">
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
          {attachments.includes(selected.address) ? <p>Attached to this pool</p> : <button type="button" className="primary" disabled={!canSign || !canPropose || working} onClick={() => void run(() => proposeAttachment(selected))}>Propose attachment</button>}
        </>}
      </>}
    </div>
    {!canPropose && <p>Attachment proposals are unavailable for this pool layout.</p>}
    {!canSign && <p>Connect ComFi Wallet, Phantom, or Backpack to propose an attachment.</p>}
    {working && <p role="status">Submitting attachment proposal…</p>}
    {status && <>
      <p role="status" className="transaction-result">{status}</p>
      <button type="button" className="outline" onClick={onViewProposals}>View proposals</button>
    </>}
    {error && <p role="alert" className="pool-error">{error}</p>}
  </section>
}

export function AutomationAuthoring() {
  const wallet = useWallet()
  const [typeId, setTypeId] = useState(sampleAutomations[0].typeId)
  const [prompt, setPrompt] = useState('')
  const [draftSource, setDraftSource] = useState('')
  const [draft, setDraft] = useState<AutomationDraft | null>(null)
  const draftRequest = useRef<AbortController | null>(null)
  const { working, error, setError, status, setStatus, alive, run } = useAutomationAction()
  const canSign = wallet.connected && wallet.walletMode !== 'mock'

  useEffect(() => () => draftRequest.current?.abort(), [])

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

  async function publish(draft: AutomationDraft) {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const program = new PublicKey(wallet.programId)
    const publication = await prepareAutomationPublication(program, new PublicKey(wallet.publicKey), draft, true)
    const existing = await fetchAutomationManifest(connection, program, publication.address)
    if (!alive.current) throw new Error('Wallet or network changed before signing.')
    if (existing) {
      if (!publication.matches(existing)) throw new Error('Automation address is occupied by a different manifest.')
      setStatus(<>Already published at <CopyAddress address={publication.address.toBase58()} label="manifest address" />.</>)
      return
    }
    const signature = await wallet.sendTransaction(new Transaction().add(publication.instruction))
    if (alive.current) setStatus(<>Published automation at <CopyAddress address={publication.address.toBase58()} label="manifest address" />. Confirmed transaction {signature}</>)
  }

  return <section className="page automation-panel" aria-labelledby="automation-authoring">
    <div className="section-head">
      <div>
        <h1 id="automation-authoring">Write automations</h1>
        <p>Check your pool’s Automations tab for an existing match before writing a new one.</p>
      </div>
      <a className="text-button" href={automationSkillUrl} download="SKILL.md">Download the skill for your AI app</a>
    </div>
    <div className="automation-form">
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
      <label>Import a JSON manifest<input type="file" accept=".json,application/json" disabled={working} onChange={event => {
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
      <label>Manifest JSON<textarea rows={9} spellCheck={false} disabled={working} value={draftSource} onChange={event => { setDraftSource(event.target.value); setDraft(null); setStatus(''); setError('') }} /></label>
      <button type="button" className="outline" disabled={working || !draftSource.trim()} onClick={() => void run(async () => setReviewed(JSON.parse(draftSource)))}>Validate draft</button>
      {draft && <>
        <DeployerDetails typeId={draft.typeId} />
        <p>Publishing records the manifest publicly and makes it searchable from a pool’s Automations tab.</p>
        <button type="button" className="primary" disabled={!canSign || working} onClick={() => void run(() => publish(draft))}>Publish to catalog</button>
      </>}
    </div>
    {!canSign && <p>Connect ComFi Wallet, Phantom, or Backpack to publish.</p>}
    {working && <p role="status">Working on your automation request…</p>}
    {status && <p role="status" className="transaction-result">{status}</p>}
    {error && <p role="alert" className="pool-error">{error}</p>}
  </section>
}
