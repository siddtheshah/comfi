import BN from 'bn.js'
import { PublicKey, type AccountMeta } from '@solana/web3.js'

// Mirrors Proposal::required_votes for Anchor's lower-camel-case actions.
export function effectiveThreshold({ action, voteThreshold }: { action: object, voteThreshold: number }) {
  if (!Number.isInteger(voteThreshold) || voteThreshold < 100 || voteThreshold > 10000) {
    throw new Error('Invalid vote threshold')
  }
  const variants = Object.entries(action)
  if (variants.length !== 1 || !variants[0][1] || typeof variants[0][1] !== 'object' || Array.isArray(variants[0][1])) {
    throw new Error('Invalid proposal action')
  }
  switch (variants[0][0]) {
    case 'setSpenderLimit': case 'configurationModification': case 'evictMember': case 'installAutomation':
      return Math.max(voteThreshold, 6667)
    case 'closePool': case 'approveWithdrawal': case 'admitMember':
    case 'configureAutomation': case 'invokeAutomation': case 'uninstallAutomation':
      return Math.max(voteThreshold, 5001)
    default: throw new Error('Invalid proposal action')
  }
}

export type GovernanceProposal = {
  actionBinding?: PublicKey | null
  action: {
    setSpenderLimit?: { member: PublicKey }
    admitMember?: { candidateWallet: PublicKey, vouchedBy: PublicKey }
    evictMember?: { member: PublicKey }
    configurationModification?: object
  }
}

type GovernanceProgram = {
  programId: PublicKey
  account: {
    automationInstallation?: {
      fetch(key: PublicKey, commitment: 'confirmed'): Promise<{ implementationProgram: PublicKey }>
    }
  }
}

const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
const meta = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isWritable, isSigner: false })

// Return the exact account suffix after the proposal. Reinstallation can
// invalidate a synthetic spender, so use the approved installation even when
// the currently derived spender ID differs from the target.
export async function rolloverGovernanceAccounts(
  program: GovernanceProgram, pool: PublicKey, proposal: GovernanceProposal, endingCycle: BN, publishing = false,
): Promise<AccountMeta[]> {
  const { action, actionBinding } = proposal
  if (Object.values(action).filter(Boolean).length !== 1 || (actionBinding && !action.setSpenderLimit)) {
    throw new Error('Expected one governance action')
  }
  const derive = (seed: string, ...parts: Buffer[]) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), ...parts], program.programId,
  )[0]
  if (action.setSpenderLimit) {
    if (!BN.isBN(endingCycle) || endingCycle.isNeg() || endingCycle.addn(1).bitLength() > 64) {
      throw new RangeError('Spender limit requires a valid next cycle')
    }
    const { member } = action.setSpenderLimit
    const cycle = meta(derive('cycle', member.toBuffer(), endingCycle.addn(1).toArrayLike(Buffer, 'le', 8)), true)
    if (!actionBinding) return [meta(member, true), cycle]
    if (publishing) return [cycle]
    if (!program.account.automationInstallation) throw new Error('Missing automation installation IDL')
    const { implementationProgram } = await program.account.automationInstallation.fetch(actionBinding, 'confirmed')
    const programData = PublicKey.findProgramAddressSync([implementationProgram.toBuffer()], loader)[0]
    return [meta(actionBinding), meta(implementationProgram), meta(programData), cycle]
  }
  if (action.admitMember) {
    const { vouchedBy, candidateWallet } = action.admitMember
    return [vouchedBy, candidateWallet].map(wallet => meta(derive('member', wallet.toBuffer()), true))
  }
  if (action.evictMember) return [meta(action.evictMember.member, true)]
  if (action.configurationModification) return []
  throw new Error('Unsupported rollover governance action')
}
