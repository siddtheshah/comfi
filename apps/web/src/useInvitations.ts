import { useEffect, useRef, useState } from 'react'
import { Connection } from '@solana/web3.js'
import { buildGovernanceTransaction, fetchGovernance } from './governance'
import { invitationGovernance } from './invitation-governance'
import { INVITATIONS_STORAGE_KEY, loadInvitations, onInvitationsChange, readInvitation, revokeInvitation, saveInvitation } from './invitation-engine'
import type { InvitationRecord } from './invitation-types'
import { useWallet } from './wallet'

type TrackedInvitation = { record: InvitationRecord; error?: string; executionBlocker?: string }
const approved = (status: InvitationRecord['status']) => status === 'proposal_executable' || status === 'proposal_waiting'
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function useInvitations(onNotice: (notice: string) => void) {
  const { endpoint, network, programId, publicKey, walletMode, sendTransaction } = useWallet()
  const source = JSON.stringify([endpoint, network, programId, publicKey, walletMode])
  const active = useRef(source)
  active.current = source
  const [tracked, setTracked] = useState<Record<string, TrackedInvitation>>({})
  const [loadedSource, setLoadedSource] = useState('')
  const attempted = useRef(new Set<string>())
  const wake = useRef<() => void>(() => {})
  const execute = useRef<(id: string) => Promise<void>>(async () => { throw new Error('Connect the inviter wallet.') })

  useEffect(() => {
    if (!publicKey) return
    const connection = new Connection(endpoint, 'confirmed')
    let disposed = false
    let syncing = false
    const own = (record: InvitationRecord) => record.inviterAddress === publicKey &&
      (!record.ownerKey || (record.network === network && record.programId === programId))
    const current = () => !disposed && active.current === source
    const update = (record: InvitationRecord, error?: string, executionBlocker?: string) => {
      if (!current()) return
      setLoadedSource(source)
      setTracked(items => ({
        ...items,
        [record.inviteId]: {
          record,
          executionBlocker,
          error: error ?? (record.status === 'wallet_submitted' && attempted.current.has(record.inviteId) ? items[record.inviteId]?.error : undefined),
        },
      }))
    }

    const sync = async () => {
      if (syncing || !current()) return
      syncing = true
      try {
        const records = Object.values(loadInvitations()).filter(own)
        if (!records.length) return
        const snapshots = new Map<string, ReturnType<typeof fetchGovernance>>()
        let genesis: Promise<string> | undefined

        for (const saved of records) {
          if (!current()) return
          let record = saved
          try {
            if (!record.ownerKey) {
              update({ ...record, status: 'legacy', candidateWallet: undefined, proposalId: undefined })
              continue
            }
            if (record.status === 'revoked' || record.status === 'expired') { update(record); continue }
            genesis ??= connection.getGenesisHash()
            if (record.genesisHash !== await genesis) throw new Error('Switch to the invitation’s original Solana cluster.')
            const incoming = await readInvitation(record)
            const candidateWallet = incoming.candidateWallet
            if (!candidateWallet) {
              const status = incoming.revoked ? 'revoked' : incoming.expired ? 'expired' : 'pending_submission'
              update({ ...record, status })
              continue
            }
            if (!current()) return
            if (record.candidateWallet && record.candidateWallet !== candidateWallet) throw new Error('The relay returned a different wallet for this invitation.')
            if (!record.candidateWallet) {
              record = { ...record, status: 'wallet_submitted', candidateWallet, candidateName: incoming.candidateName ?? record.candidateName, submittedAt: incoming.submittedAt ?? undefined }
              saveInvitation(record)
              onNotice('An invitee submitted their wallet.')
            }

            let snapshot = snapshots.get(record.poolAddress)
            if (!snapshot) {
              snapshot = fetchGovernance(connection, programId, record.poolAddress)
              snapshots.set(record.poolAddress, snapshot)
            }
            const currentSnapshot = await snapshot
            const state = invitationGovernance(record, currentSnapshot)
            record = { ...record, status: state.status, proposalId: state.proposal?.id.toString() ?? record.proposalId, proposalAddress: state.proposal?.address ?? record.proposalAddress }
            if (!current()) return
            const stored = loadInvitations()[record.inviteId]
            if (stored.status !== record.status || stored.proposalAddress !== record.proposalAddress || (state.proposal && stored.pendingProposal)) {
              // Retain an in-flight transaction written by another tab until a matching proposal is visible.
              record.pendingProposal = state.proposal ? undefined : stored.pendingProposal
              saveInvitation(record)
              if (approved(record.status) && !approved(stored.status)) onNotice('An admission proposal was approved.')
              if (record.status === 'admitted' && stored.status !== 'admitted') onNotice('An invitee’s admission was confirmed on Solana.')
            }
            update(record, undefined, state.executionBlocker)
            if (record.status !== 'wallet_submitted' || record.admissionMode !== 'InviteVouched' || walletMode === 'mock') continue
            if (attempted.current.has(record.inviteId)) {
              // Keep the last signing error visible until a retry or an on-chain transition.
              continue
            }
            if (currentSnapshot.pool.metrics?.admissionMode !== 'InviteVouched') continue
            if (state.existingMember) throw new Error('This wallet already has a membership record.')
            const id = record.inviteId
            await navigator.locks.request(`comfi:invite:${record.genesisHash}:${programId}:${record.poolAddress}`, { ifAvailable: true }, async lock => {
              if (!lock || !current()) return
              const latest = loadInvitations()[id]
              // A different tab may have submitted while this tab was reading.
              if (latest.proposalAddress) return
              if (latest.pendingProposal) {
                const pending = latest.pendingProposal
                const [statuses, height] = await Promise.all([
                  connection.getSignatureStatuses([pending.signature], { searchTransactionHistory: true }),
                  connection.getBlockHeight('confirmed'),
                ])
                const status = statuses.value[0]
                if (status?.err || (!status && height > pending.expiry)) {
                  saveInvitation({ ...latest, pendingProposal: undefined })
                } else {
                  return
                }
              }
              const fresh = await fetchGovernance(connection, programId, record.poolAddress)
              const freshState = invitationGovernance(record, fresh)
              if (freshState.status !== 'wallet_submitted' || !current()) return
              if (freshState.existingMember) throw new Error('This wallet already has a membership record.')
              attempted.current.add(id)
              const tx = buildGovernanceTransaction(programId, publicKey, fresh, {
                kind: 'create', action: { kind: 'AdmitMember', candidateWallet, vouchedBy: publicKey },
              })
              const address = tx.instructions[0].keys[3].pubkey.toBase58()
              await sendTransaction(tx, (signature, { lastValidBlockHeight }) => {
                saveInvitation({ ...loadInvitations()[id], pendingProposal: { address, signature, expiry: lastValidBlockHeight } })
              })
              if (current()) onNotice('The admission proposal was confirmed on Solana.')
            })
          } catch (error) {
            update(record, message(error))
          }
        }
      } finally {
        syncing = false
      }
    }

    wake.current = () => { void sync().catch(error => { if (current()) onNotice(message(error)) }) }
    execute.current = async id => {
      const record = loadInvitations()[id]
      if (!record || !own(record) || !current() || walletMode === 'mock') throw new Error('Connect the inviter wallet to execute admission.')
      if (record.genesisHash !== await connection.getGenesisHash()) throw new Error('Switch to the invitation’s original Solana cluster.')
      const snapshot = await fetchGovernance(connection, programId, record.poolAddress)
      const state = invitationGovernance(record, snapshot)
      if (state.status !== 'proposal_executable' || !state.proposal || !current()) throw new Error('The proposal is not ready for execution.')
      await sendTransaction(buildGovernanceTransaction(programId, publicKey, snapshot, { kind: 'execute', proposal: state.proposal }))
      if (current()) wake.current()
    }

    const refresh = wake.current
    const timer = setInterval(refresh, 10_000)
    const unsubscribe = onInvitationsChange(refresh)
    const syncTabs = (event: StorageEvent) => { if (event.key === INVITATIONS_STORAGE_KEY) refresh() }
    window.addEventListener('storage', syncTabs)
    refresh()
    return () => {
      disposed = true
      clearInterval(timer)
      unsubscribe()
      window.removeEventListener('storage', syncTabs)
    }
  }, [source, endpoint, network, programId, publicKey, walletMode, sendTransaction, onNotice])

  return {
    invitations: publicKey && loadedSource === source ? Object.values(tracked).filter(item =>
      item.record.inviterAddress === publicKey && (!item.record.ownerKey || (item.record.network === network && item.record.programId === programId))) : [],
    retry(id: string) { attempted.current.delete(id); wake.current() },
    async revoke(record: InvitationRecord) { await revokeInvitation(record); onNotice('Invitation revoked.') },
    execute: (id: string) => execute.current(id),
  }
}
