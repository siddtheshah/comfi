import { PublicKey, type AccountMeta } from '@solana/web3.js'

type StagedAction = { installation: PublicKey, specHash: readonly number[] | Uint8Array }
export type RolloverAutomationAction = {
  installAutomation?: StagedAction
  configureAutomation?: StagedAction
  invokeAutomation?: StagedAction
  uninstallAutomation?: { installation: PublicKey }
}

type Confirmed<T> = { fetch(key: PublicKey, commitment: 'confirmed'): Promise<T> }
export type RolloverAutomationProgram = {
  programId: PublicKey
  account: {
    automationInstallation?: Confirmed<{
      pool: PublicKey
      instance: PublicKey
      parentDeployer: PublicKey
      deployerProgram: PublicKey
      implementationProgram: PublicKey
      originatingProposal: PublicKey
    }>
    automationProposalSpec?: Confirmed<{
      pool: PublicKey
      spec: {
        installation: PublicKey
        calls: { accounts: { pubkey: PublicKey, isWritable: boolean }[] }[]
      }
    }>
  }
}

const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
const meta = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isWritable, isSigner: false })

// Supply only the suffix after the proposal. Keep repeated invocation roles in
// their exact approved order. The provider receives only the dispatch PDA signer.
export async function rolloverAutomationAccounts(
  program: RolloverAutomationProgram, pool: PublicKey, action: RolloverAutomationAction, expired = false,
): Promise<AccountMeta[]> {
  const staged = action.installAutomation ?? action.configureAutomation ?? action.invokeAutomation
  const installation = staged?.installation ?? action.uninstallAutomation?.installation
  if (!installation || Object.values(action).filter(Boolean).length !== 1) {
    throw new Error('Expected one automation lifecycle action')
  }
  if (!program.account.automationInstallation) throw new Error('Missing automation installation IDL')
  const info = await program.account.automationInstallation.fetch(installation, 'confirmed')
  const derive = (seed: string, ...keys: Buffer[]) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys], program.programId,
  )[0]
  if (!info.pool.equals(pool) || !derive('automation_installation', pool.toBuffer(), info.instance.toBuffer()).equals(installation)) {
    throw new Error('Wrong automation installation for this pool')
  }
  if (!staged) return [meta(installation, true)]

  if (staged.specHash.length !== 32 || staged.specHash.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error('Invalid automation spec hash')
  }
  const spec = derive('automation_spec', pool.toBuffer(), Buffer.from(staged.specHash))
  if (expired) return [meta(installation, true), meta(spec)]
  const programData = PublicKey.findProgramAddressSync([info.implementationProgram.toBuffer()], loader)[0]
  const accounts = [
    meta(installation, true), meta(spec), meta(info.implementationProgram), meta(programData),
    meta(derive('automation_dispatch', installation.toBuffer())),
  ]
  if (action.invokeAutomation) {
    if (!program.account.automationProposalSpec) throw new Error('Missing automation spec IDL')
    const record = await program.account.automationProposalSpec.fetch(spec, 'confirmed')
    if (!record.pool.equals(pool) || !record.spec.installation.equals(installation)) {
      throw new Error('Wrong automation invocation spec')
    }
    for (const call of record.spec.calls) {
      for (const role of call.accounts) accounts.push(meta(role.pubkey, role.isWritable))
    }
  } else {
    accounts.push(meta(info.parentDeployer, true), meta(info.deployerProgram), meta(info.instance, true))
  }
  return accounts
}
