import { Buffer } from 'buffer'
import { CopyAddress } from './CopyAddress'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Connection, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import automationSkillUrl from '../../../skills/comfi-automation/SKILL.md?url&no-inline'
import { automationDeployers, sampleAutomations, type AutomationDraft } from './automation-deployers'
import {
  authorAutomation,
  buildDeployProviderInstanceInstruction,
  buildFundAutomationVaultInstruction,
  buildPrepareInstallationInstruction,
  buildStageAutomationSpecInstruction,
  deriveInstallationPda,
  deriveInstanceAuthorityPda,
  deriveProposalSpecPda,
  deriveProviderAutomationPda,
  fetchAutomationInstallation,
  fetchAutomationProposalSpec,
  fetchPoolAutomationVault,
  fetchPoolInstallations,
  fetchPublishedDeployers,
  fetchRegisteredDeployer,
  formatConfigBytes,
  inspectProgramDeployment,
  prepareDeployerPublication,
  searchPublishedDeployers,
  type AutomationInstallation,
  type AutomationProposalSpec,
  type PoolAutomationVault,
  type RegisteredAutomationDeployer,
} from './automation-chain'
import { buildGovernanceTransaction, fetchGovernance, type ProposalAction } from './governance'
import { useWallet } from './wallet'

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function formatLamports(lamports: bigint) {
  const whole = lamports / 1_000_000_000n
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '')
  return `${whole}${frac ? `.${frac}` : ''} SOL (${lamports.toString()} lamports)`
}

function DeployerDetails({ typeId }: { typeId: string }) {
  const metadata = automationDeployers.getMetadata(typeId)
  return metadata ? <div className="automation-deployer">
    <h3>Deployer details</h3>
    <dl>
      <dt>Deployer</dt><dd>{metadata.label}</dd>
      <dt>Type provider</dt><dd>{metadata.provider}</dd>
      <dt>Deployer program</dt><dd><CopyAddress address={metadata.deployerProgramId} label="deployer program address" /></dd>
      <dt>Implementation program</dt><dd><CopyAddress address={metadata.implementationProgramId} label="implementation program address" /></dd>
    </dl>
    <p>{metadata.description}</p>
  </div> : <p>Deployer adapter metadata is unavailable in this app build; on-chain program bindings are shown above.</p>
}

function DeployerCatalogContents({ entry }: { entry: RegisteredAutomationDeployer }) {
  return <div className="automation-manifest">
    <strong>{entry.title}</strong>
    <p>{entry.description}</p>
    <dl>
      <dt>Type</dt><dd>{entry.typeId}</dd>
      <dt>Interface</dt><dd>v{entry.interfaceVersion}</dd>
      <dt>Authority</dt><dd><CopyAddress address={entry.authority} label="deployer authority address" /></dd>
      <dt>Parent deployer</dt><dd><CopyAddress address={entry.deployer} label="parent deployer address" /></dd>
      <dt>Deployer program</dt><dd><CopyAddress address={entry.deployerProgram} label="deployer program address" /></dd>
      <dt>Implementation</dt><dd><CopyAddress address={entry.implementationProgram} label="implementation program address" /></dd>
      <dt>Approved slot</dt><dd>{entry.approvedDeploymentSlot.toString()}</dd>
      <dt>Catalog entry</dt><dd><CopyAddress address={entry.address} label="catalog entry address" /></dd>
    </dl>
    <DeployerDetails typeId={entry.typeId} />
    <pre>{entry.defaultConfigJson}</pre>
  </div>
}

export type ProposalAutomationContext = {
  loading: boolean
  error?: string
  installation?: AutomationInstallation
  spec?: AutomationProposalSpec
}

export function useAutomationProposalContext(pool: string, action?: ProposalAction): ProposalAutomationContext | null {
  const { endpoint, programId } = useWallet()
  const key = action && (
    action.kind === 'InstallAutomation' ||
    action.kind === 'ConfigureAutomation' ||
    action.kind === 'InvokeAutomation' ||
    action.kind === 'UninstallAutomation' ||
    action.kind === 'ConfigureAutomationVault'
  )
    ? `${endpoint}:${programId}:${pool}:${JSON.stringify(action)}`
    : null

  const [state, setState] = useState<{ key: string; installation?: AutomationInstallation; spec?: AutomationProposalSpec; error?: string } | null>(null)

  useEffect(() => {
    if (!key || !action) return
    let current = true
    const connection = new Connection(endpoint, 'confirmed')
    const comfi = new PublicKey(programId)
    const poolKey = new PublicKey(pool)

    const load = async () => {
      let installation: AutomationInstallation | undefined
      let spec: AutomationProposalSpec | undefined
      if ('installation' in action) {
        const fetched = await fetchAutomationInstallation(connection, comfi, new PublicKey(action.installation))
        if (!fetched) throw new Error('Automation installation account is missing from the selected network.')
        installation = fetched
      }
      if ('specHashHex' in action) {
        const specPda = deriveProposalSpecPda(comfi, poolKey, Buffer.from(action.specHashHex, 'hex'))
        const fetchedSpec = await fetchAutomationProposalSpec(connection, comfi, specPda)
        if (!fetchedSpec) throw new Error('Automation proposal specification is missing from the selected network.')
        spec = fetchedSpec
      }
      return { installation, spec }
    }

    void load().then(
      res => { if (current) setState({ key, ...res }) },
      err => { if (current) setState({ key, error: errorMessage(err) }) },
    )
    return () => { current = false }
  }, [key, action, endpoint, programId, pool])

  if (!key) return null
  if (!state || state.key !== key) return { loading: true }
  return { loading: false, error: state.error, installation: state.installation, spec: state.spec }
}

export function AutomationProposalContextDetails({ context }: { context: ProposalAutomationContext | null }) {
  if (!context) return null
  if (context.loading) return <p role="status">Loading automation installation and specification…</p>
  if (context.error) return <p role="alert">{context.error}</p>
  const { installation, spec } = context
  return <div className="automation-manifest">
    {installation && <dl>
      <dt>Installation</dt><dd><CopyAddress address={installation.address} label="installation address" /> ({installation.status} · gen {installation.generation.toString()})</dd>
      <dt>Parent deployer</dt><dd><CopyAddress address={installation.parentDeployer} label="parent deployer address" /></dd>
      <dt>Implementation</dt><dd><CopyAddress address={installation.implementationProgram} label="implementation program address" /> (slot {installation.approvedDeploymentSlot.toString()})</dd>
      <dt>Upgrade authority</dt><dd>{installation.programUpgradeAuthority ? <CopyAddress address={installation.programUpgradeAuthority} label="program upgrade authority" /> : 'Immutable'}</dd>
      <dt>Instance</dt><dd><CopyAddress address={installation.instance} label="automation instance address" /></dd>
      <dt>Instance PDA</dt><dd><CopyAddress address={installation.instanceAuthority} label="instance authority PDA" /></dd>
    </dl>}
    {spec && <>
      <dl>
        <dt>Spec kind</dt><dd>{spec.spec.kind}</dd>
        {spec.spec.policy && <>
          <dt>SOL lifetime cap</dt><dd>{formatLamports(spec.spec.policy.lifetimeCapLamports)}</dd>
          <dt>Per-draw cap</dt><dd>{spec.spec.policy.perDrawCapLamports > 0n ? formatLamports(spec.spec.policy.perDrawCapLamports) : 'Unbounded per draw'}</dd>
          <dt>Window cap</dt><dd>{spec.spec.policy.windowSeconds > 0n ? `${formatLamports(spec.spec.policy.windowCapLamports)} per ${spec.spec.policy.windowSeconds.toString()}s` : 'None'}</dd>
          <dt>Payout recipient</dt><dd><CopyAddress address={spec.spec.policy.recipient} label="SOL policy recipient" /></dd>
        </>}
        {spec.spec.vaultRecipients && <>
          <dt>Credited closure</dt><dd><CopyAddress address={spec.spec.vaultRecipients.creditedClosureRecipient} label="credited SOL closure recipient" /></dd>
          <dt>Rent closure</dt><dd><CopyAddress address={spec.spec.vaultRecipients.rentClosureRecipient} label="rent reserve closure recipient" /></dd>
          <dt>Unsolicited closure</dt><dd><CopyAddress address={spec.spec.vaultRecipients.unsolicitedClosureRecipient} label="unsolicited SOL closure recipient" /></dd>
        </>}
        {spec.spec.calls.length > 0 && <><dt>Dispatched calls</dt><dd>{spec.spec.calls.length} ordered CPI instruction(s)</dd></>}
      </dl>
      {spec.spec.configBytes.length > 0 && <pre>{formatConfigBytes(spec.spec.configBytes)}</pre>}
    </>}
  </div>
}

export function AutomationProposalDetails({ pool, action }: { pool: string; action: ProposalAction }) {
  return <AutomationProposalContextDetails context={useAutomationProposalContext(pool, action)} />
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
  const [catalog, setCatalog] = useState<RegisteredAutomationDeployer[]>([])
  const [installations, setInstallations] = useState<AutomationInstallation[]>([])
  const [vault, setVault] = useState<PoolAutomationVault | null>(null)
  const [query, setQuery] = useState('')
  const [selectedAddress, setSelectedAddress] = useState('')
  const [fundSolAmount, setFundSolAmount] = useState('0.05')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const { working, error, status, setStatus, alive, run } = useAutomationAction()
  const canSign = wallet.connected && wallet.walletMode !== 'mock'
  const results = searchPublishedDeployers(catalog, query)
  const selected = results.find(item => item.address === selectedAddress)

  useEffect(() => {
    let current = true
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const program = new PublicKey(wallet.programId)
    const poolAddress = new PublicKey(pool)
    setLoading(true)
    setLoadError('')
    void Promise.all([
      fetchPublishedDeployers(connection, program),
      fetchPoolInstallations(connection, program, poolAddress),
      fetchPoolAutomationVault(connection, program, poolAddress),
    ]).then(([items, installed, solVault]) => {
      if (current) {
        setCatalog(items)
        setInstallations(installed)
        setVault(solVault)
      }
    }, failure => {
      if (current) {
        setCatalog([])
        setInstallations([])
        setVault(null)
        setLoadError(errorMessage(failure))
      }
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [wallet.endpoint, wallet.programId, pool, refresh])

  function installationForDeployer(entry: RegisteredAutomationDeployer) {
    const instance = deriveProviderAutomationPda(
      new PublicKey(entry.implementationProgram),
      new PublicKey(entry.deployer),
      new PublicKey(pool),
    ).toBase58()
    return installations.find(item => item.instance === instance)
  }

  async function proposeInstallation(choice: RegisteredAutomationDeployer) {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    if (!canPropose) throw new Error('Automation proposals are unavailable for this pool layout.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const comfiProgram = new PublicKey(wallet.programId)
    const poolKey = new PublicKey(pool)
    const signer = new PublicKey(wallet.publicKey)
    const deployerKey = new PublicKey(choice.deployer)
    const deployerProgramKey = new PublicKey(choice.deployerProgram)
    const implProgramKey = new PublicKey(choice.implementationProgram)

    const [entry, deployment, snapshot, currentInstallations] = await Promise.all([
      fetchRegisteredDeployer(connection, comfiProgram, new PublicKey(choice.address)),
      inspectProgramDeployment(connection, implProgramKey),
      fetchGovernance(connection, wallet.programId, pool),
      fetchPoolInstallations(connection, comfiProgram, poolKey),
    ])
    if (!entry?.listed) throw new Error('The selected automation deployer is unavailable in the published catalog.')

    const instanceKey = deriveProviderAutomationPda(implProgramKey, deployerKey, poolKey)
    const [instanceAuthority] = deriveInstanceAuthorityPda(implProgramKey, instanceKey)
    const installationKey = deriveInstallationPda(comfiProgram, poolKey, instanceKey)
    const existingInst = currentInstallations.find(i => i.address === installationKey.toBase58())
    if (existingInst?.status === 'Active') throw new Error('This automation instance is already active on the pool.')
    if (snapshot.proposals.some(p => p.action.kind === 'InstallAutomation' && p.action.installation === installationKey.toBase58() && p.state !== 'Rejected' && p.state !== 'Executed')) {
      throw new Error('This pool already has a pending installation proposal for this automation.')
    }

    const adapter = automationDeployers.find(entry.typeId)
    let configBytes = entry.defaultConfigBytes
    let policyDefaults = {
      lifetimeCapLamports: 100_000_000n,
      perDrawCapLamports: 20_000_000n,
      windowSeconds: 0n,
      windowCapLamports: 0n,
      durationSeconds: 86_400n * 30n,
    }
    if (adapter && configBytes.length > 0) {
      const parsed = adapter.decodeConfig(configBytes)
      configBytes = adapter.encodeConfig(parsed)
      policyDefaults = adapter.defaultPolicy(parsed)
    }

    const tx = new Transaction()
    const instanceInfo = await connection.getAccountInfo(instanceKey, 'confirmed')
    if (!instanceInfo) {
      const deployIx = buildDeployProviderInstanceInstruction(implProgramKey, comfiProgram, signer, deployerKey, poolKey)
      tx.add(deployIx.instruction)
    }
    if (!existingInst || existingInst.approvedDeploymentSlot !== deployment.deployedSlot) {
      const prep = buildPrepareInstallationInstruction(
        comfiProgram,
        signer,
        poolKey,
        deployerKey,
        deployerProgramKey,
        implProgramKey,
        deployment.programData,
        instanceKey,
      )
      tx.add(prep.instruction)
    }

    const staged = await buildStageAutomationSpecInstruction(comfiProgram, signer, poolKey, {
      kind: 'Install',
      installation: installationKey.toBase58(),
      expectedGeneration: existingInst?.generation ?? 0n,
      expectedConfigRevision: 0n,
      approvedDeploymentSlot: deployment.deployedSlot,
      expiresAt: 0n,
      updateConfig: true,
      configBytes,
      policy: {
        recipient: instanceAuthority.toBase58(),
        startTs: snapshot.now,
        expiryTs: snapshot.now + policyDefaults.durationSeconds,
        lifetimeCapLamports: policyDefaults.lifetimeCapLamports,
        perDrawCapLamports: policyDefaults.perDrawCapLamports,
        windowSeconds: policyDefaults.windowSeconds,
        windowCapLamports: policyDefaults.windowCapLamports,
      },
      governance: {
        voteThreshold: Math.max(snapshot.pool.voteThreshold, 6667),
        timelockSeconds: snapshot.pool.timelockSeconds,
        deadlineCycles: snapshot.pool.spenderLimitDeadlineCycles,
        executionMode: snapshot.pool.spenderLimitExecutionMode,
        maxPendingProposals: 2,
        proposalRentPayer: entry.authority,
      },
      calls: [],
      vaultRecipients: null,
    })
    tx.add(staged.instruction)

    const createTx = buildGovernanceTransaction(wallet.programId, wallet.publicKey, snapshot, {
      kind: 'create',
      action: { kind: 'InstallAutomation', installation: installationKey.toBase58(), specHashHex: staged.specHashHex },
    })
    tx.add(...createTx.instructions)

    if (!alive.current) throw new Error('Wallet, network, or pool changed before signing.')
    const signature = await wallet.sendTransaction(tx)
    if (alive.current) {
      setStatus(`Automation installation proposal submitted. Confirmed transaction ${signature}`)
      setRefresh(v => v + 1)
    }
  }

  async function proposeUninstall(inst: AutomationInstallation) {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const snapshot = await fetchGovernance(connection, wallet.programId, pool)
    const tx = buildGovernanceTransaction(wallet.programId, wallet.publicKey, snapshot, {
      kind: 'create',
      action: { kind: 'UninstallAutomation', installation: inst.address },
    })
    if (!alive.current) throw new Error('Wallet, network, or pool changed before signing.')
    const signature = await wallet.sendTransaction(tx)
    if (alive.current) {
      setStatus(`Automation uninstall proposal submitted. Confirmed transaction ${signature}`)
      setRefresh(v => v + 1)
    }
  }

  async function proposeVaultRecipients() {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    const connection = new Connection(wallet.endpoint, 'confirmed')
    const comfiProgram = new PublicKey(wallet.programId)
    const poolKey = new PublicKey(pool)
    const signer = new PublicKey(wallet.publicKey)
    const snapshot = await fetchGovernance(connection, wallet.programId, pool)
    const recipient = snapshot.pool.creator
    const staged = await buildStageAutomationSpecInstruction(comfiProgram, signer, poolKey, {
      kind: 'ConfigureVault',
      installation: SystemProgram.programId.toBase58(),
      expectedGeneration: 0n,
      expectedConfigRevision: 0n,
      approvedDeploymentSlot: 0n,
      expiresAt: 0n,
      updateConfig: false,
      configBytes: new Uint8Array(),
      policy: null,
      governance: null,
      calls: [],
      vaultRecipients: {
        creditedClosureRecipient: recipient,
        rentClosureRecipient: recipient,
        unsolicitedClosureRecipient: recipient,
      },
    })
    const createTx = buildGovernanceTransaction(wallet.programId, wallet.publicKey, snapshot, {
      kind: 'create',
      action: { kind: 'ConfigureAutomationVault', specHashHex: staged.specHashHex },
    })
    const tx = new Transaction().add(staged.instruction, ...createTx.instructions)
    if (!alive.current) throw new Error('Wallet, network, or pool changed before signing.')
    const signature = await wallet.sendTransaction(tx)
    if (alive.current) {
      setStatus(`Automation SOL vault configuration proposal submitted. Confirmed transaction ${signature}`)
      setRefresh(v => v + 1)
    }
  }

  async function fundSolVault() {
    if (!wallet.publicKey || !canSign) throw new Error('Connect a signing wallet first.')
    if (!/^\d+(\.\d{1,9})?$/.test(fundSolAmount.trim())) throw new Error('Enter a positive SOL amount with up to 9 decimals.')
    const [whole, frac = ''] = fundSolAmount.trim().split('.')
    const lamports = BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, '0'))
    if (lamports <= 0n) throw new Error('Enter a positive SOL amount.')
    const ix = buildFundAutomationVaultInstruction(
      new PublicKey(wallet.programId),
      new PublicKey(wallet.publicKey),
      new PublicKey(pool),
      lamports,
    )
    const signature = await wallet.sendTransaction(new Transaction().add(ix))
    if (alive.current) {
      setStatus(`Funded pool automation SOL vault. Confirmed transaction ${signature}`)
      setRefresh(v => v + 1)
    }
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
          {results.map(item => {
            const linked = installationForDeployer(item)
            return <option value={item.address} key={item.address}>{item.title} · {item.typeId} · {item.deployer.slice(0, 8)}{linked?.status === 'Active' ? ' · Installed' : linked ? ` · ${linked.status}` : ''}</option>
          })}
        </select></label> : <p>{query.trim() ? 'No published automations match your search.' : 'No automations have been published on this network.'}</p>}
        {selected && (() => {
          const linked = installationForDeployer(selected)
          return <>
            <DeployerCatalogContents entry={selected} />
            {linked?.status === 'Active'
              ? <p>Installed on this pool (generation {linked.generation.toString()})</p>
              : <button type="button" className="primary" disabled={!canSign || !canPropose || working} onClick={() => void run(() => proposeInstallation(selected))}>Propose installation</button>}
          </>
        })()}
      </>}
    </div>
    {!loading && !loadError && <div className="automation-manifest">
      <strong>Automation SOL vault</strong>
      {vault?.recipientsConfigured ? <>
        <dl>
          <dt>Vault PDA</dt><dd><CopyAddress address={vault.address} label="automation SOL vault address" /></dd>
          <dt>Spendable credited</dt><dd>{formatLamports(vault.spendableLamports)}</dd>
          <dt>Rent reserve</dt><dd>{formatLamports(vault.rentReserveLamports)}</dd>
        </dl>
        <div className="governance-actions">
          <label>Fund SOL<input value={fundSolAmount} disabled={working} onChange={e => setFundSolAmount(e.target.value)} /></label>
          <button type="button" className="outline" disabled={!canSign || working} onClick={() => void run(fundSolVault)}>Fund automation vault</button>
        </div>
      </> : <>
        <p>Configure closure recipients through governance before funding the pool’s automation SOL vault.</p>
        <button type="button" className="outline" disabled={!canSign || !canPropose || working} onClick={() => void run(proposeVaultRecipients)}>Propose SOL vault setup</button>
      </>}
    </div>}
    {installations.length > 0 && <div className="automation-manifest">
      <strong>Pool installations</strong>
      {installations.map(inst => <article key={inst.address}>
        <dl>
          <dt>Installation</dt><dd><CopyAddress address={inst.address} label="installation address" /> · {inst.status} (gen {inst.generation.toString()})</dd>
          <dt>Parent deployer</dt><dd><CopyAddress address={inst.parentDeployer} label="parent deployer address" /></dd>
          <dt>Instance</dt><dd><CopyAddress address={inst.instance} label="automation instance address" /></dd>
          <dt>Allowance drawn</dt><dd>{formatLamports(inst.policy.lifetimeDrawnLamports)} / {formatLamports(inst.policy.lifetimeCapLamports)}</dd>
        </dl>
        {inst.status === 'Active' && <button type="button" className="outline" disabled={!canSign || !canPropose || working} onClick={() => void run(() => proposeUninstall(inst))}>Propose uninstall</button>}
      </article>)}
    </div>}
    {!canPropose && <p>Automation proposals are unavailable for this pool layout.</p>}
    {!canSign && <p>Connect ComFi Wallet, Phantom, or Backpack to propose an installation.</p>}
    {working && <p role="status">Submitting automation transaction…</p>}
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
    setStatus('Draft validated. Review the deployer program and configuration before signing.')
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
    const comfiProgram = new PublicKey(wallet.programId)
    const meta = automationDeployers.getMetadata(draft.typeId)
    if (!meta) throw new Error(`No registered deployer adapter for ${draft.typeId}.`)
    const providerProgram = new PublicKey(meta.deployerProgramId)
    const deployment = await inspectProgramDeployment(connection, providerProgram)
    const publication = await prepareDeployerPublication(
      comfiProgram,
      providerProgram,
      new PublicKey(wallet.publicKey),
      draft,
      { listed: true, implementationProgramData: deployment.programData },
    )
    const [existingDeployer, existingCatalog] = await Promise.all([
      connection.getAccountInfo(publication.deployerAddress, 'confirmed'),
      fetchRegisteredDeployer(connection, comfiProgram, publication.catalogAddress),
    ])
    if (!alive.current) throw new Error('Wallet or network changed before signing.')
    if (existingCatalog) {
      if (!publication.matches(existingCatalog)) throw new Error('Catalog address is occupied by a different deployer registration.')
      setStatus(<>Already published deployer <CopyAddress address={publication.deployerAddress.toBase58()} label="deployer address" /> at catalog entry <CopyAddress address={publication.catalogAddress.toBase58()} label="catalog address" />.</>)
      return
    }
    const tx = new Transaction()
    if (!existingDeployer) tx.add(publication.createDeployerInstruction)
    tx.add(publication.publishCatalogInstruction)
    const signature = await wallet.sendTransaction(tx)
    if (alive.current) setStatus(<>Published automation deployer <CopyAddress address={publication.deployerAddress.toBase58()} label="deployer address" /> (catalog <CopyAddress address={publication.catalogAddress.toBase58()} label="catalog address" />). Confirmed transaction {signature}</>)
  }

  return <section className="page automation-panel" aria-labelledby="automation-authoring">
    <div className="section-head">
      <div>
        <h1 id="automation-authoring">Write automations</h1>
        <p>Check your pool’s Automations tab for an existing deployer match before deploying a new one.</p>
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
        <p>Publishing deploys the provider AutomationDeployer on-chain and registers it in the ComFi catalog so pools can deploy and install per-pool instances.</p>
        <button type="button" className="primary" disabled={!canSign || working} onClick={() => void run(() => publish(draft))}>Publish to catalog</button>
      </>}
    </div>
    {!canSign && <p>Connect ComFi Wallet, Phantom, or Backpack to publish.</p>}
    {working && <p role="status">Working on your automation request…</p>}
    {status && <p role="status" className="transaction-result">{status}</p>}
    {error && <p role="alert" className="pool-error">{error}</p>}
  </section>
}
