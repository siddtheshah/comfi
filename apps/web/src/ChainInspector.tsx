import { Connection, PublicKey, type AccountInfo, type VersionedTransactionResponse } from '@solana/web3.js'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { DISCRIMINATORS, readProgress, decodeWithdrawal, failureReasons } from '../../../extensions/comfi-mcp/src/rollover'
import { formatExactUsdc as usdc } from './solana'
import { CopyAddress } from './CopyAddress'
import { fromBase58 } from './in-browser-wallet'
import { NETWORK_LABELS } from './network'
import { useWallet } from './wallet'
import './chain-inspector.css'

type LookupKind = 'account' | 'transaction'
type Lookup = { kind: LookupKind; input: string }
type Read<T> = { value: T; error?: never } | { error: string; value?: never }
type Deployment = {
  slot: number
  programStatus: string
  configStatus: string
}
type LookupResult =
  | { kind: 'account'; address: string; account: AccountInfo<Buffer>; slot: number; settlement?: string }
  | { kind: 'transaction'; signature: string; transaction: VersionedTransactionResponse }

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function inspectProgramAccount(program: PublicKey, address: PublicKey, account: AccountInfo<Buffer>) {
  if (!program.equals(account.owner)) return
  const data = account.data
  if (DISCRIMINATORS.RolloverProgress.every((v, i) => data[i] === v)) {
    const pool = new PublicKey(data.subarray(8, 40)).toBase58()
    const state = readProgress(program, pool, [{ pubkey: address, account }])!
    return `Rollover · ${state.phase} · Cycle ${state.endingCycle} · ${state.pendingOperations} pending operations · ${usdc(state.reservedRebate)} reserved`
      + (state.lastCompletedCycle !== null ? ` · Cycle ${state.lastCompletedCycle} paid ${usdc(state.lastRebatePaid)} for ${state.lastCompletedOperations} operations` : '')
  }
  if (DISCRIMINATORS.WithdrawalRequest.every((v, i) => data[i] === v)) {
    const request = decodeWithdrawal(address.toBase58(), data)
    return `Withdrawal #${request.id} · ${request.status} · ${usdc(request.amount)} · ${request.requiresProposal ? 'Rollover only' : 'Capped spend'}`
      + (request.failure ? ` · ${failureReasons[request.failure]}` : '')
      + (request.retryProposal !== null ? ` · Fresh vote #${request.retryProposal}` : '')
  }
}

async function inspect(connection: Connection, { kind, input }: Lookup, program: PublicKey): Promise<LookupResult> {
  if (kind === 'account') {
    const address = new PublicKey(input)
    const { context, value } = await connection.getAccountInfoAndContext(address, 'confirmed')
    if (!value) throw new Error('Account not found on the selected network.')
    return { kind, address: address.toBase58(), account: value, slot: context.slot, settlement: inspectProgramAccount(program, address, value) }
  }

  if (input.length > 88 || fromBase58(input).length !== 64) {
    throw new Error('Enter a 64-byte Solana transaction signature in Base58.')
  }
  const transaction = await connection.getTransaction(input, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
  if (!transaction) throw new Error('Transaction not found on the selected network.')
  return { kind, signature: input, transaction }
}

export function ChainInspector() {
  const { network, endpoint, programId, publicKey } = useWallet()
  const connection = useMemo(() => new Connection(endpoint, {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
  }), [endpoint])
  const program = useMemo(() => new PublicKey(programId), [programId])
  const global = useMemo(() => PublicKey.findProgramAddressSync([new TextEncoder().encode('global')], program)[0], [program])
  const [deploymentRead, setDeploymentRead] = useState<Read<Deployment>>()
  const [refresh, setRefresh] = useState(0)
  const [kind, setKind] = useState<LookupKind>('account')
  const [input, setInput] = useState('')
  const [lookup, setLookup] = useState<Lookup>()
  const [result, setResult] = useState<Read<LookupResult>>()

  useEffect(() => {
    let active = true
    void connection.getMultipleAccountsInfoAndContext([program, global], 'confirmed').then(({ context, value }) => {
      if (!active) return
      const [programAccount, config] = value
      setDeploymentRead({ value: {
        slot: context.slot,
        programStatus: programAccount ? (programAccount.executable ? 'Executable' : 'Not executable') : 'Account missing',
        configStatus: config ? (config.owner.equals(program) ? 'Present' : 'Unexpected owner') : 'Account missing',
      } })
    }, error => { if (active) setDeploymentRead({ error: errorMessage(error) }) })
    return () => { active = false }
  }, [connection, program, global, refresh])

  useEffect(() => {
    if (!lookup) return
    let active = true
    void inspect(connection, lookup, program).then(value => {
      if (active) setResult({ value })
    }, error => { if (active) setResult({ error: errorMessage(error) }) })
    return () => { active = false }
  }, [connection, lookup, program])

  function submitLookup(event: FormEvent) {
    event.preventDefault()
    setResult(undefined)
    setLookup({ kind, input: input.trim() })
  }

  function inspectAddress(address: string) {
    setKind('account')
    setInput(address)
    setResult(undefined)
    setLookup({ kind: 'account', input: address })
  }

  const deployment = deploymentRead?.value
  return <section className="page chain-inspector">
    <header className="inspector-heading">
      <h1>Chain inspector</h1>
      <p>Check the ComFi deployment and inspect accounts or transactions on {NETWORK_LABELS[network]}.</p>
    </header>

    <section className="inspector-card" aria-labelledby="inspector-deployment">
      <div className="inspector-card-header">
        <h2 id="inspector-deployment">Deployment</h2>
        <button className="refresh-btn" type="button" onClick={() => {
          setDeploymentRead(undefined)
          setRefresh(value => value + 1)
        }} disabled={!deploymentRead}>Refresh deployment</button>
      </div>
      <dl className="inspector-facts">
        <div><dt>RPC endpoint</dt><dd><CopyAddress address={endpoint} label="inspector RPC endpoint" /></dd></div>
        <div><dt>Confirmed slot</dt><dd>{deployment?.slot.toLocaleString() ?? '—'}</dd></div>
        <div>
          <dt>ComFi program</dt>
          <dd><CopyAddress address={programId} label="ComFi program address" /><button type="button" className="refresh-btn" onClick={() => inspectAddress(programId)}>Inspect program</button></dd>
          {deployment && <dd className="inspector-secondary">{deployment.programStatus}</dd>}
        </div>
        <div>
          <dt>Global config</dt>
          <dd><CopyAddress address={global.toBase58()} label="global config address" /><button type="button" className="refresh-btn" onClick={() => inspectAddress(global.toBase58())}>Inspect global config</button></dd>
          {deployment && <dd className="inspector-secondary">{deployment.configStatus}</dd>}
        </div>
      </dl>
      {!deploymentRead && <p role="status">Reading deployment…</p>}
      {deploymentRead?.error && <p className="inspector-error" role="alert">{deploymentRead.error}</p>}
    </section>

    <section className="inspector-card" aria-labelledby="inspector-lookup">
      <div className="inspector-card-header">
        <h2 id="inspector-lookup">Look up on-chain data</h2>
        {publicKey && <button className="refresh-btn" type="button" onClick={() => inspectAddress(publicKey)}>Inspect connected wallet</button>}
      </div>
      <form className="inspector-form" onSubmit={submitLookup}>
        <label>Lookup type
          <select value={kind} onChange={event => {
            setKind(event.target.value === 'transaction' ? 'transaction' : 'account')
            setInput('')
            setResult(undefined)
            setLookup(undefined)
          }}>
            <option value="account">Account</option>
            <option value="transaction">Transaction</option>
          </select>
        </label>
        <label>{kind === 'account' ? 'Account address' : 'Transaction signature'}
          <input value={input} onChange={event => setInput(event.target.value)} spellCheck={false} autoComplete="off" required />
        </label>
        <button type="submit" className="primary">Inspect</button>
      </form>
      <div className="inspector-result" aria-live="polite">
        {lookup && !result && <p role="status">Reading {lookup.kind}…</p>}
        {result?.error && <p className="inspector-error" role="alert">{result.error}</p>}
        {result?.value && <InspectionResult result={result.value} />}
      </div>
    </section>
  </section>
}

function InspectionResult({ result }: { result: LookupResult }) {
  if (result.kind === 'account') {
    const { address, account, slot } = result
    return <dl className="inspector-facts">
      <div><dt>Address</dt><dd><CopyAddress address={address} label="account address" /></dd></div>
      <div><dt>Owner</dt><dd><CopyAddress address={account.owner.toBase58()} label="account owner" /></dd></div>
      <div><dt>Balance</dt><dd>{Number.isSafeInteger(account.lamports) ? `${account.lamports.toLocaleString()} lamports` : 'Outside the supported integer range'}</dd></div>
      <div><dt>Executable</dt><dd>{account.executable ? 'Yes' : 'No'}</dd></div>
      <div><dt>Observed slot</dt><dd>{slot.toLocaleString()}</dd></div>
      {result.settlement && <div className="inspector-wide"><dt>Settlement</dt><dd>{result.settlement}</dd></div>}
      <div><dt>Data size</dt><dd>{account.data.length.toLocaleString()} bytes</dd></div>
      {account.data.length > 0 && <div className="inspector-wide">
        <dt>First {Math.min(64, account.data.length)} data bytes (hex)</dt>
        <dd><code>{account.data.subarray(0, 64).toString('hex')}</code></dd>
      </div>}
    </dl>
  }
  const { signature, transaction } = result
  const { meta, slot } = transaction
  return <div>
    <dl className="inspector-facts">
      <div className="inspector-wide"><dt>Signature</dt><dd><CopyAddress address={signature} label="transaction signature" /></dd></div>
      <div><dt>Slot</dt><dd>{slot.toLocaleString()}</dd></div>
      <div><dt>Execution</dt><dd>{meta ? (meta.err ? 'Failed' : 'Succeeded') : 'Metadata unavailable'}</dd></div>
      <div><dt>SOL fee payer</dt><dd><CopyAddress address={transaction.transaction.message.staticAccountKeys[0].toBase58()} label="fee payer" /></dd></div>
      {meta && <div><dt>Fee</dt><dd>{meta.fee.toLocaleString()} lamports</dd></div>}
      {meta?.err && <div className="inspector-wide"><dt>Transaction error</dt><dd><code>{JSON.stringify(meta.err)}</code></dd></div>}
    </dl>
    {meta?.logMessages?.length ? <div className="inspector-logs">
      <h3>Transaction logs</h3>
      <pre>{meta.logMessages.join('\n')}</pre>
    </div> : null}
  </div>
}
