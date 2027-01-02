import { CopyAddress, CopyAddressButton } from './CopyAddress'
import { useEffect, useRef, useState } from 'react'
import { PaymentDetails, RolloverStatus } from './RolloverStatus'
import { OperatorPanel, VoteTerms } from './OperatorPanel'
import { actionRecorded, isOperatorAction, buildOperatorTransaction, closureState, type OperatorAction } from './operator'
import { Connection } from '@solana/web3.js'
import { AutomationProposalContextDetails, AutomationProposalDetails, useAutomationProposalContext } from './AutomationPanel'
import { useWallet } from './wallet'
import { formatExactUsdc as formatUsdc } from './solana'
import { withdrawalIntent, isBudgetProposal, spendRestriction, standaloneProof, automationSpenderId, buildGovernanceTransaction, fetchGovernance, genericProposalKinds, isAutomationProposalKind, parseUsdc, proposalEligibility, votingPower, type GovernanceSnapshot, type Proposal, type ProposalAction, type ProposalOrigin } from './governance'

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-6)}`
const proposalSections: { origin: ProposalOrigin; heading: string; empty: string }[] = [
  { origin: 'member', heading: 'Member proposals', empty: 'No proposals from members yet.' },
  { origin: 'automation', heading: 'Automation proposals', empty: 'No proposals from automations yet.' },
]
function actionDetails(proposal: Proposal, snapshot: GovernanceSnapshot, programId: string) {
  const a = proposal.action
  switch (a.kind) {
    case 'InstallAutomation': return <>Activate automation installation <CopyAddress address={a.installation} label="installation address" short={6} /> and dispatch its on-chain install hook.</>
    case 'ConfigureAutomation': return <>Update configuration, governance rules, or approved deployment for installation <CopyAddress address={a.installation} label="installation address" short={6} />.</>
    case 'InvokeAutomation': return <>Dispatch an approved batch of ordered CPI calls to installation <CopyAddress address={a.installation} label="installation address" short={6} />.</>
    case 'UninstallAutomation': return <>Revoke spending authority and uninstall <CopyAddress address={a.installation} label="installation address" short={6} />.</>
    case 'SetSpenderLimit': {
      const installation = snapshot.installations?.find(i => automationSpenderId(programId, i) === a.member)
      return <>{installation && <>Automation <CopyAddress address={installation.address} label="installation address" /> · </>}
        <CopyAddress address={a.member} label="spender account address" short={6} /> · {formatUsdc(a.cap)} for the next cycle after budget acceptance</>
    }
    case 'ApproveWithdrawal': {
      const intent = withdrawalIntent(snapshot, proposal)
      return <>Withdrawal request <CopyAddress address={a.request} label="withdrawal request address" short={6} />
        {intent ? <>
          <br />Pay <strong>{formatUsdc(intent.request.amount)}</strong> to SPL token account <CopyAddress address={intent.request.recipient} label="recipient address" />
          <br />USDC mint <CopyAddress address={intent.mint} label="USDC mint" />
          <br /><strong>Approval follows this address and mint.</strong> A third party may control the account.
          Whoever controls it at payment receives the funds, even if control changes or the account is recreated.
          Once accepted, payment cannot be redirected.
        </> : <strong> Cannot verify withdrawal amount, token account and mint. Refresh before approving.</strong>}</>
    }
    case 'EvictMember': return <>Remove member <CopyAddress address={a.member} label="member account address" short={6} />. Refundable capital is preserved.</>
    case 'AdmitMember': return <>Admit <CopyAddress address={a.candidateWallet} label="candidate wallet address" short={6} /> · vouched by <CopyAddress address={a.vouchedBy} label="voucher address" short={6} /></>
    case 'ClosePool': return 'Close the pool and enable member closure refunds.'
    case 'ConfigurationModification': return `Threshold ${(a.voteThreshold / 100).toFixed(2)}% · ${a.cycleDurationSeconds} second cycles · ${formatUsdc(a.memberObligationAmount)} obligation · deadlines ${a.spenderLimitDeadlineCycles}/${a.withdrawalDeadlineCycles}/${a.configModificationDeadlineCycles} cycles · execution ${a.spenderLimitExecutionMode}/${a.withdrawalExecutionMode}/${a.configModificationExecutionMode} · cranker rebate ${formatUsdc(a.rebateRate)} per operation, capped at ${formatUsdc(a.rebateCap)} per cycle`
  }
}
export function GovernanceView({ address }: { address: string }) {
  const wallet = useWallet()
  const source = `${wallet.endpoint}:${wallet.programId}:${address}:${wallet.publicKey ?? ''}`
  const sourceRef = useRef(source); sourceRef.current = source
  const revision = useRef(0)
  const [loaded, setLoaded] = useState<{ source: string; snapshot: GovernanceSnapshot } | null>(null)
  const snapshot = loaded?.source === source ? loaded.snapshot : null
  const [error, setError] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false)
  const [vote, setVote] = useState<Proposal | null>(null), [creating, setCreating] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const voteAutomationContext = useAutomationProposalContext(address, vote?.action)
  useEffect(() => {
    let disposed = false
    let pending = false
    setLoaded(null); setError(''); setVote(null); setCreating(false); setBusy(false)
    const load = async () => {
      if (pending) return
      pending = true
      const request = ++revision.current
      try {
        const result = await fetchGovernance(new Connection(wallet.endpoint, 'confirmed'), wallet.programId, address)
        if (!disposed && sourceRef.current === source && request === revision.current) { setLoaded({ source, snapshot: result }); setError('') }
      } catch (failure) {
        if (!disposed && sourceRef.current === source) { setLoaded(null); setError(failure instanceof Error ? failure.message : String(failure)) }
      } finally { pending = false }
    }
    void load()
    const timer = setInterval(() => void load(), 10_000)
    return () => { disposed = true; clearInterval(timer) }
  }, [source, refresh, wallet.endpoint, wallet.programId, address])
  useEffect(() => { setMessage('') }, [source])
  const rolling = Boolean(snapshot?.progress?.active || snapshot?.pool.metrics.scanningWithdrawals || snapshot?.pool.metrics.rolloverCursor)
  const closure = snapshot && closureState(snapshot, wallet.publicKey)
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || !snapshot) return
    const params = new URLSearchParams(window.location.search)
    if (address !== params.get('pool')) return
    if (!params.has('proposalId')) {
      const action = params.get('comfiAction')
      const id = action === 'settle_withdrawal' ? 'liability-' + params.get('index') :
        action === 'collect_rebate' ? 'rebate-' + params.get('transition') : action?.includes('closure') ? 'closure-ballot' : null
      if (id) {
        opened.current = true
        const target = document.getElementById(id)
        if (target) target.scrollIntoView()
        else setMessage('Linked action is no longer outstanding. Review the latest pool state.')
      }
      return
    }
    opened.current = true
    const p = snapshot.proposals.find(p => p.id.toString() === params.get('proposalId'))
    if (!p) return setError('Linked proposal is unavailable. Refresh to check its status.')
    if (params.get('comfiAction') === 'execute_proposal' && p.action.kind === 'ApproveWithdrawal') {
      setMessage('Approved withdrawals settle only at rollover. No manual execution is available.')
    }
    document.getElementById(`proposal-${p.id}`)?.focus()
  }, [address, snapshot])
  const own = snapshot?.members.find(m => m.wallet === wallet.publicKey)
  const canSign = wallet.connected && wallet.walletMode !== 'mock'
  const transact = async (operation: Parameters<typeof buildGovernanceTransaction>[3] | OperatorAction) => {
    if (!snapshot || !wallet.publicKey || busy) return
    setBusy(true); setError(''); setMessage('')
    let submitted = ''
    try {
      // Re-read chain state before requesting the wallet signature.
      const fresh = await fetchGovernance(new Connection(wallet.endpoint, 'confirmed'), wallet.programId, address)
      if (sourceRef.current !== source) throw new Error('Wallet or network changed; retry.')
      if (fresh.pool.currentCycle !== snapshot.pool.currentCycle) throw new Error('Cycle changed. Refresh and review the action again.')
      const op = 'proposal' in operation ? { ...operation, proposal: fresh.proposals.find(p => p.address === operation.proposal.address)! } : operation
      if ('proposal' in op && !op.proposal) throw new Error('Proposal no longer exists; refresh.')
      if (operation.kind === 'vote' && operation.approve && operation.proposal.action.kind === 'ApproveWithdrawal') {
        const reviewed = withdrawalIntent(snapshot, operation.proposal)
        const current = op.kind === 'vote' && withdrawalIntent(fresh, op.proposal)
        if (!reviewed || !current || reviewed.mint !== current.mint || reviewed.request.address !== current.request.address
          || reviewed.request.amount !== current.request.amount || reviewed.request.recipient !== current.request.recipient) {
          throw new Error('Payment details changed. Refresh and review the withdrawal again.')
        }
      }
      if (op.kind === 'create' && fresh.pool.nextProposalId !== snapshot.pool.nextProposalId) throw new Error('Proposal list changed. Refresh and review again.')
      const tx = isOperatorAction(op) ? buildOperatorTransaction(wallet.programId, wallet.publicKey, fresh, op)
        : buildGovernanceTransaction(wallet.programId, wallet.publicKey, fresh, op)
      const signature = await wallet.sendTransaction(tx, signature => { submitted = signature })
      if (sourceRef.current === source) { setMessage(`Confirmed transaction: ${signature}`); setVote(null); setCreating(false); setRefresh(n => n + 1) }
    } catch (failure) {
      if (sourceRef.current !== source) return
      const reason = failure instanceof Error ? failure.message : String(failure)
      if (!submitted) return setError(reason)
      setVote(null); setCreating(false)
      try {
        const current = await fetchGovernance(new Connection(wallet.endpoint, 'confirmed'), wallet.programId, address)
        if (sourceRef.current !== source) return
        ++revision.current
        setLoaded({ source, snapshot: current })
        const recorded = actionRecorded(snapshot, current, wallet.publicKey, operation)
        setMessage(`Signature ${submitted} · ${reason} · ${recorded ? 'The requested change is recorded on chain. No retry needed.' : 'No matching change confirmed yet. Check the signature before retrying.'}`)
      } catch (readError) {
        if (sourceRef.current === source) {
          setLoaded(null)
          setError(`Signature ${submitted} · ${reason}. Unable to verify the checkpoint. ${String(readError)}`)
        }
      }
    } finally { if (sourceRef.current === source) setBusy(false) }
  }
  const voteYesBlocked = Boolean(
    (snapshot && vote?.action.kind === 'ApproveWithdrawal' && !withdrawalIntent(snapshot, vote)) ||
    vote && isAutomationProposalKind(vote.action.kind) && (voteAutomationContext?.loading || voteAutomationContext?.error),
  )
  return <section className="governance-view" aria-label="Governance and proposals">
    <div className="section-head"><div><h2>Governance & proposals</h2><p>Live chain state · refreshes every 10 seconds</p></div><button className="primary" disabled={!snapshot || !snapshot.pool.metrics || !canSign || busy || rolling || closure?.won || snapshot.pool.metrics.isLocked || snapshot.pool.metrics.isClosing} onClick={() => setCreating(true)}>Create Proposal</button></div>
    {!canSign && <p>Select and connect ComFi Wallet, Phantom or Backpack to sign governance transactions.</p>}
    {error && <p className="pool-error" role="alert">{error}<button className="outline" onClick={() => setRefresh(n => n + 1)}>Retry</button></p>}
    {message && <p role="status" className="transaction-result">{message}</p>}
    {!snapshot && !error && <p role="status">Loading governance…</p>}
    {snapshot?.pool.metrics && <>
      <RolloverStatus snapshot={snapshot} />
      <OperatorPanel snapshot={snapshot} wallet={wallet.publicKey} disabled={!canSign || busy} submit={op => void transact(op)} />
      {snapshot.withdrawals.filter(r => r.status === 'Pending' && !r.requiresProposal).map(r =>
        <article key={r.address} className="governance-proposal">
          <strong>Pending capped withdrawal · {formatUsdc(r.amount)}</strong>
          <p>Spender <CopyAddress address={r.requester} label="spender address" /> · Recipient <CopyAddress address={r.recipient} label="recipient account" /></p>
          {spendRestriction(snapshot, r, own) && <p>{spendRestriction(snapshot, r, own)}</p>}
          <button className="outline" disabled={busy || !canSign || rolling || !!spendRestriction(snapshot, r, own)} onClick={() => void transact({ kind: 'spend', request: r.address })}>Execute withdrawal</button>
        </article>)}
      {proposalSections.map(({ origin, heading, empty }) => {
        const proposals = snapshot.proposals.filter(proposal => proposal.origin === origin)
        return <section className="governance-group" key={origin} aria-label={heading}>
          <h3>{heading}</h3>
          {proposals.length === 0 ? <p>{empty}</p> : proposals.map(p => {
            const eligibility = proposalEligibility(snapshot.pool, p, snapshot.now, snapshot.cycleElectorates?.[p.deadlineCycle.toString()])
            const action = p.action
            const proof = standaloneProof(snapshot, p)
            const blocked = typeof proof === 'string'
            const request = action.kind === 'ApproveWithdrawal' ? snapshot.withdrawals.find(r => r.address === action.request) : null
            const power = votingPower(snapshot.pool, own, p.action)
            const voted = snapshot.receipts.some(r => r.proposal === p.address && r.voter === own?.address)
            return <article className="governance-proposal" id={`proposal-${p.id}`} tabIndex={-1} key={p.address}>
              <div className="section-head compact"><h4>#{p.id.toString()} · {p.action.kind}</h4><span className={`tag proposal-${p.state.toLowerCase()}`}>{eligibility.status}</span></div>
              <p>{actionDetails(p, snapshot, wallet.programId)}</p>
              {request && <PaymentDetails snapshot={snapshot} request={request} proposal={p} />}
              <VoteTerms proposal={p} />
              {blocked && !isBudgetProposal(p) && p.state === 'Executable' && <p>{proof}</p>}
              {isAutomationProposalKind(p.action.kind) && <AutomationProposalDetails pool={address} action={p.action} />}
              <p>Proposal <CopyAddress address={p.address} label="proposal address" /></p>
              {p.terms.tally && <p>{p.yesVotes + p.noVotes} of {p.terms.tally.available} available VTC cast · {p.terms.tally.turnoutBps / 100}% turnout required · {p.terms.tally.completed} cycles counted</p>}
              <p>YES {p.yesVotes} · NO {p.noVotes}{eligibility.required !== undefined && ` · ${eligibility.required} YES required, with more YES than NO`}</p>
              {eligibility.required === undefined && eligibility.status === 'Open' && <p>The deadline cycle’s electorate was unavailable.</p>}
              <p>Voting cycles {p.votingCycle.toString()}–{p.deadlineCycle.toString()} · Current cycle {snapshot.pool.currentCycle.toString()} · {!p.terms.tally && p.executionMode === 'threshold_met' ? 'Finalize when threshold is met or after deadline' : 'Finalize after deadline cycle'}</p>
              {!isBudgetProposal(p) && action.kind !== 'ClosePool' && p.state === 'Executable' && <p>Execution from cycle {p.executableCycle.toString()} and {new Date(Number(p.executableAfter) * 1000).toLocaleString()} · {eligibility.canExecute && !blocked ? 'Ready' : 'Waiting for delay or pool eligibility'}</p>}
              {!eligibility.cycleCurrent && <p className="pool-warning">Cycle rollover is required before governance transactions.</p>}
              <div className="governance-actions">
                <button className="outline" disabled={busy || !canSign || !eligibility.canVote || !power.eligible || (voted && !p.terms.tally)} onClick={() => setVote(p)}>{voted ? (p.terms.tally ? 'Change vote' : 'Already voted') : 'Vote'}</button>
                {action.kind !== 'ClosePool' && <button className="outline" disabled={busy || !canSign || !eligibility.canFinalize} onClick={() => void transact({ kind: 'finalize', proposal: p })}>Finalize result</button>}
                {!isBudgetProposal(p) && <button className="primary" disabled={busy || !canSign || blocked || !eligibility.canExecute} onClick={() => void transact({ kind: 'execute', proposal: p })}>{action.kind === 'ClosePool' ? 'Resolve legacy closure' : 'Execute proposal'}</button>}
              </div>
              {!power.eligible && <small>{power.reason}</small>}
            </article>
          })}
        </section>
      })}
      {vote && <div className="governance-overlay"><section className="governance-dialog" role="dialog" aria-modal="true" aria-labelledby="vote-title"><h2 id="vote-title">Vote on #{vote.id.toString()} · {vote.action.kind}</h2>
        <p>{actionDetails(vote, snapshot, wallet.programId)}</p>
        <VoteTerms proposal={vote} />
        {isAutomationProposalKind(vote.action.kind) && <AutomationProposalContextDetails context={voteAutomationContext} />}
        {error && <p role="alert">{error}</p>}{busy && <p role="status">Awaiting wallet approval and chain confirmation…</p>}<dl><dt>Current cycle funded</dt><dd>{own?.isFunded && own.fundedCycle === snapshot.pool.currentCycle ? 'Yes' : 'No'}</dd><dt>Funded streak</dt><dd>{own?.fundedCycleStreak.toString() ?? '0'} cycles</dd><dt>Maturation</dt><dd>{own?.isMaturedVoter ? 'Matured voter' : 'Not matured'} · required streak {snapshot.pool.metrics.votingMaturationCycles.toString()} cycles</dd></dl>
        <p>{votingPower(snapshot.pool, own, vote.action).reason}</p>
        <div className="governance-actions"><button className="primary" disabled={busy || voteYesBlocked} onClick={() => void transact({ kind: 'vote', proposal: vote, approve: true })}>Vote YES</button><button className="outline" disabled={busy} onClick={() => void transact({ kind: 'vote', proposal: vote, approve: false })}>Vote NO</button><button className="outline" disabled={busy} onClick={() => setVote(null)}>Cancel</button></div>
      </section></div>}
      {creating && <CreateProposal snapshot={snapshot} ownAddress={own?.wallet ?? ''} busy={busy} transactionError={error} close={() => setCreating(false)} submit={(action, policy) => void transact({ kind: 'create', action, policy })} />}
    </>}
    {busy && <p role="status">Awaiting wallet approval and chain confirmation…</p>}
  </section>
}
function CreateProposal({ snapshot, ownAddress, busy, transactionError, close, submit }: { transactionError: string; snapshot: GovernanceSnapshot; ownAddress: string; busy: boolean; close: () => void; submit: (action: ProposalAction, policy: Proposal['terms']['policy']) => void }) {
  const pool = snapshot.pool
  const [kind, setKind] = useState<typeof genericProposalKinds[number]>('SetSpenderLimit'), [target, setTarget] = useState(''), [amount, setAmount] = useState('100'), [candidate, setCandidate] = useState(''), [vouch] = useState(ownAddress), [error, setError] = useState('')
  const [blocking, setBlocking] = useState(false)
  const [defer, setDefer] = useState(''), [revote, setRevote] = useState('')
  const usdcInput = (value: bigint) => (value / 1_000_000n).toString() + '.' + (value % 1_000_000n).toString().padStart(6, '0')
  const [config, setConfig] = useState({ voteThreshold: pool.voteThreshold.toString(), cycleDurationSeconds: pool.cycleDurationSeconds.toString(), memberObligationAmount: usdcInput(pool.memberObligationAmountAtomic), rebateRate: usdcInput(pool.metrics.rebateRate), rebateCap: usdcInput(pool.metrics.rebateCap), spenderLimitDeadlineCycles: pool.spenderLimitDeadlineCycles.toString(), withdrawalDeadlineCycles: pool.withdrawalDeadlineCycles.toString(), configModificationDeadlineCycles: pool.configModificationDeadlineCycles.toString(), spenderLimitExecutionMode: pool.spenderLimitExecutionMode, withdrawalExecutionMode: pool.withdrawalExecutionMode, configModificationExecutionMode: pool.configModificationExecutionMode })
  const { programId } = useWallet()
  const selectedInstallation = snapshot.installations?.find(i => automationSpenderId(programId, i) === target)
  const selectedMember = snapshot.members.find(member => member.address === target)
  const selectedRequest = snapshot.withdrawals.find(request => request.address === target)
  const action = (): ProposalAction => {
    switch (kind) {
      case 'ClosePool': throw new Error('Use the independent closure ballot')
      case 'SetSpenderLimit': return { kind, member: target, cap: parseUsdc(amount) }
      case 'EvictMember': return { kind, member: target }
      case 'ApproveWithdrawal': return { kind, request: target }
      case 'AdmitMember': return { kind, candidateWallet: candidate.trim(), vouchedBy: vouch }
      case 'ConfigurationModification': return { kind, voteThreshold: Number(config.voteThreshold), cycleDurationSeconds: BigInt(config.cycleDurationSeconds), memberObligationAmount: parseUsdc(config.memberObligationAmount), rebateRate: parseUsdc(config.rebateRate), rebateCap: parseUsdc(config.rebateCap), spenderLimitDeadlineCycles: BigInt(config.spenderLimitDeadlineCycles), withdrawalDeadlineCycles: BigInt(config.withdrawalDeadlineCycles), configModificationDeadlineCycles: BigInt(config.configModificationDeadlineCycles), spenderLimitExecutionMode: config.spenderLimitExecutionMode, withdrawalExecutionMode: config.withdrawalExecutionMode, configModificationExecutionMode: config.configModificationExecutionMode }
    }
  }
  return <div className="governance-overlay"><section className="governance-dialog" role="dialog" aria-modal="true" aria-labelledby="create-proposal-title"><h2 id="create-proposal-title">Create Proposal</h2>
    <form onSubmit={event => { event.preventDefault(); setError(''); try { submit(action(), { blocking, deferCycles: defer ? Number(defer) : null, reproposeAfter: revote ? Number(revote) : null }) } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) } }}>
      <label>Proposal type<select value={kind} onChange={e => { setKind(e.target.value as typeof genericProposalKinds[number]); setTarget(''); setBlocking(false); setDefer(''); setRevote(e.target.value === 'ApproveWithdrawal' ? '1' : '') }}>{genericProposalKinds.filter(k => k !== 'ClosePool').map(k => <option key={k}>{k}</option>)}</select></label>
      {(kind === 'SetSpenderLimit' || kind === 'EvictMember') && <label>{kind === 'SetSpenderLimit' ? 'Target spender' : 'Target member'}
        <select required value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">Select {kind === 'SetSpenderLimit' ? 'spender' : 'member'}</option>
          {snapshot.members.filter(m => m.status === 'Active').map(m => <option key={m.address} value={m.address}>{m.wallet} · {m.role}</option>)}
          {kind === 'SetSpenderLimit' && snapshot.installations?.filter(i => i.status === 'Active').map(i =>
            <option key={i.address} value={automationSpenderId(programId, i)}>Automation · {short(i.address)}</option>)}
        </select>
      </label>}
      {(kind === 'SetSpenderLimit' || kind === 'EvictMember') && selectedMember &&
        <p>Target wallet <CopyAddress address={selectedMember.wallet} label="target wallet address" /></p>}
      {kind === 'SetSpenderLimit' && selectedInstallation && <p>
        Installation <CopyAddress address={selectedInstallation.address} label="installation address" />
        A budget grant applies next cycle. A spending limit grants no voting rights.
      </p>}
      {kind === 'SetSpenderLimit' && <label>USDC limit per cycle<input required inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label>}
      {kind === 'ApproveWithdrawal' && <label>Pending request<select required value={target} onChange={e => setTarget(e.target.value)}><option value="">Select request</option>{snapshot.withdrawals.filter(r => r.status === 'Pending' && r.requiresProposal && r.retryProposal === null).map(r => <option key={r.address} value={r.address}>{short(r.address)} · {formatUsdc(r.amount)} → {short(r.recipient)}</option>)}</select></label>}
      {kind === 'ApproveWithdrawal' && selectedRequest && <>
        <p>Request account <CopyAddress address={selectedRequest.address} label="withdrawal request address" /></p>
        <p>Recipient account <CopyAddress address={selectedRequest.recipient} label="recipient account address" /></p>
      </>}
      {kind === 'AdmitMember' && <>
        <label>Candidate wallet<input required value={candidate} onChange={e => setCandidate(e.target.value)} /></label>
        {candidate.trim() && <CopyAddressButton address={candidate.trim()} label="candidate wallet address" />}
        {vouch && <p>Inviter wallet <CopyAddress address={vouch} label="inviter wallet address" /></p>}
      </>}
      {kind === 'ConfigurationModification' && Object.entries(config).map(([key,value]) => <label key={key}>{key === 'rebateRate' ? 'USDC per operation' : key === 'rebateCap' ? 'USDC cap per cycle' : key}{key.endsWith('ExecutionMode') ? <select value={value} onChange={e => setConfig(c => ({ ...c, [key]: e.target.value }))}><option value="on_deadline">On deadline</option><option value="threshold_met">Threshold met</option></select> : <input required value={value} onChange={e => setConfig(c => ({ ...c, [key]: e.target.value }))} />}</label>)}
      <fieldset><legend>Execution terms</legend>
        {kind === 'ConfigurationModification' && <label className="policy-toggle"><input type="checkbox" checked={blocking} onChange={e => { setBlocking(e.target.checked); setDefer('') }} />Block rollover up to 195 minutes (nonfinancial edits only)</label>}
        {!blocking && <label>Deferral after first eligibility (cycles)<input type="number" min="1" max="366" placeholder="No deferral" value={defer} onChange={e => setDefer(e.target.value)} /></label>}
        <label>Fresh vote after failure (cycles)<input type="number" min="1" max="366" placeholder="Never" value={revote} onChange={e => setRevote(e.target.value)} /></label>
        <p>Withdrawals, limits, contributions and rebates share a single budget decision at rollover.</p>
      </fieldset>
      <p>New proposals queue for voting starting next cycle. The contract controls approval and execution.</p>
      {(error || transactionError) && <p role="alert">{error || transactionError}</p>}
      {busy && <p role="status">Awaiting wallet approval and chain confirmation…</p>}
      <div className="governance-actions"><button className="primary" disabled={busy}>Submit proposal</button><button type="button" className="outline" disabled={busy} onClick={close}>Cancel</button></div>
    </form>
  </section></div>
}
