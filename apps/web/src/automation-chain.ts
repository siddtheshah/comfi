import { Buffer } from 'buffer'
import { Connection, PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from '@solana/web3.js'
import { automationDeployers, type AutomationDraft } from './automation-deployers.ts'
import { toBase58, type ExecutionMode } from './solana.ts'

export const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
export const BPF_LOADER_V2_PROGRAM_ID = new PublicKey('BPFLoader2111111111111111111111111111111111')

export const AUTOMATION_DISCRIMINATORS = {
  RegisteredAutomationDeployer: Buffer.from([32, 204, 91, 236, 166, 226, 241, 94]),
  AutomationInstallation: Buffer.from([8, 182, 66, 48, 40, 60, 130, 178]),
  AutomationProposalSpec: Buffer.from([81, 15, 131, 76, 59, 107, 197, 123]),
  PoolAutomationVault: Buffer.from([26, 181, 236, 91, 42, 235, 53, 202]),
  AutomationSettlement: Buffer.from([125, 98, 128, 30, 35, 24, 32, 3]),
  AutomationDeployer: Buffer.from([20, 42, 122, 70, 205, 177, 182, 217]),
  Automation: Buffer.from([235, 214, 138, 190, 117, 163, 210, 233]),
} as const

export const AUTOMATION_INSTRUCTIONS = {
  publish_automation_deployer: Buffer.from([5, 151, 130, 207, 149, 61, 142, 75]),
  prepare_automation_installation: Buffer.from([13, 221, 188, 226, 107, 225, 46, 120]),
  stage_automation_spec: Buffer.from([66, 198, 102, 81, 211, 192, 131, 91]),
  create_automation_proposal: Buffer.from([69, 49, 180, 49, 173, 15, 122, 28]),
  execute_configure_automation_vault: Buffer.from([35, 183, 76, 248, 243, 100, 83, 243]),
  fund_automation_vault: Buffer.from([4, 126, 82, 164, 91, 120, 95, 98]),
  execute_install_automation: Buffer.from([58, 170, 252, 189, 225, 158, 78, 191]),
  execute_configure_automation: Buffer.from([21, 160, 167, 29, 169, 229, 208, 184]),
  execute_invoke_automation: Buffer.from([138, 28, 239, 69, 106, 24, 85, 21]),
  execute_uninstall_automation: Buffer.from([231, 192, 222, 178, 7, 245, 249, 83]),
  pull_automation_sol: Buffer.from([253, 155, 63, 218, 129, 249, 245, 192]),
  finalize_automation_vault_closure: Buffer.from([108, 201, 164, 193, 30, 230, 161, 95]),
  provider_create_deployer: Buffer.from([251, 255, 245, 92, 40, 127, 150, 190]),
  provider_deploy_automation: Buffer.from([230, 69, 247, 158, 97, 2, 166, 140]),
} as const

export type AutomationDeployerAccount = {
  address: string
  deployerProgram: string
  interfaceVersion: number
  authority: string
  implementationProgram: string
  typeId: string
  title: string
  description: string
}

export type AutomationInstanceAccount = {
  address: string
  implementationProgram: string
  interfaceVersion: number
  parentPool: string
  parentDeployer: string
  deployerProgram: string
  authority: string
  authorityBump: number
  installed: boolean
  configRevision: bigint
  configHashHex: string
}

export type RegisteredAutomationDeployer = {
  address: string
  listed: boolean
  deployer: string
  deployerProgram: string
  implementationProgram: string
  authority: string
  interfaceVersion: number
  approvedDeploymentSlot: bigint
  typeId: string
  title: string
  description: string
  defaultConfigBytes: Uint8Array
  defaultConfigJson: string
}

export type AutomationInstallationStatus = 'Prepared' | 'Active' | 'Uninstalled'

export type AutomationGovernanceConfig = {
  voteThreshold: number
  timelockSeconds: bigint
  deadlineCycles: bigint
  executionMode: ExecutionMode
  maxPendingProposals: number
  pendingProposals: number
  proposalRentPayer: string
}

export type AutomationSolPolicy = {
  recipient: string
  startTs: bigint
  expiryTs: bigint
  lifetimeCapLamports: bigint
  lifetimeDrawnLamports: bigint
  perDrawCapLamports: bigint
  windowSeconds: bigint
  windowCapLamports: bigint
  windowStartTs: bigint
  windowDrawnLamports: bigint
}

export type AutomationInstallation = {
  address: string
  pool: string
  parentDeployer: string
  deployerProgram: string
  implementationProgram: string
  instance: string
  instanceAuthority: string
  dispatchAuthorityBump: number
  status: AutomationInstallationStatus
  approvedDeploymentSlot: bigint
  programUpgradeAuthority: string | null
  generation: bigint
  configRevision: bigint
  configHashHex: string
  policyRevision: bigint
  governance: AutomationGovernanceConfig
  policy: AutomationSolPolicy
  originatingProposal: string
}

export type PoolAutomationVault = {
  address: string
  pool: string
  totalLamports: bigint
  creditedLamports: bigint
  rentReserveLamports: bigint
  unsolicitedLamports: bigint
  spendableLamports: bigint
  creditedClosureRecipient: string
  rentClosureRecipient: string
  unsolicitedClosureRecipient: string
  recipientsConfigured: boolean
}

export type AutomationSpecKind = 'Install' | 'Configure' | 'Invoke' | 'ConfigureVault'

export type AutomationCallSpec = {
  instructionData: Uint8Array
  accounts: { pubkey: string; isWritable: boolean }[]
}

export type AutomationPolicyArgs = {
  recipient: string
  startTs: bigint
  expiryTs: bigint
  lifetimeCapLamports: bigint
  perDrawCapLamports: bigint
  windowSeconds: bigint
  windowCapLamports: bigint
}

export type AutomationGovernanceArgs = {
  voteThreshold: number
  timelockSeconds: bigint
  deadlineCycles: bigint
  executionMode: ExecutionMode
  maxPendingProposals: number
  proposalRentPayer: string
}

export type AutomationVaultRecipientsArgs = {
  creditedClosureRecipient: string
  rentClosureRecipient: string
  unsolicitedClosureRecipient: string
}

export type AutomationProposalSpecArgs = {
  kind: AutomationSpecKind
  installation: string
  expectedGeneration: bigint
  expectedConfigRevision: bigint
  approvedDeploymentSlot: bigint
  expiresAt: bigint
  updateConfig: boolean
  configBytes: Uint8Array
  policy: AutomationPolicyArgs | null
  governance: AutomationGovernanceArgs | null
  calls: AutomationCallSpec[]
  vaultRecipients: AutomationVaultRecipientsArgs | null
}

export type AutomationProposalSpec = {
  address: string
  pool: string
  specHashHex: string
  spec: AutomationProposalSpecArgs
}

export type ProgramDeploymentInspection = {
  programData: PublicKey | null
  deployedSlot: bigint
  upgradeAuthority: string | null
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function u16Le(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 65_535) throw new Error('Invalid u16 value.')
  const b = Buffer.alloc(2)
  b.writeUInt16LE(value, 0)
  return b
}

function u32Le(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw new Error('Invalid u32 value.')
  const b = Buffer.alloc(4)
  b.writeUInt32LE(value, 0)
  return b
}

function u64Le(value: bigint, signed = false) {
  if (typeof value !== 'bigint' || value < (signed ? -(1n << 63n) : 0n) || value > (signed ? (1n << 63n) - 1n : (1n << 64n) - 1n)) {
    throw new Error('Invalid 64-bit integer.')
  }
  const b = Buffer.alloc(8)
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (signed) view.setBigInt64(0, value, true)
  else view.setBigUint64(0, value, true)
  return b
}

function encodeString(value: string, max: number, label: string) {
  const bytes = Buffer.from(value, 'utf8')
  if (!bytes.length || bytes.length > max) throw new Error(`${label} exceeds its on-chain field limit (${max} bytes).`)
  return Buffer.concat([u32Le(bytes.length), bytes])
}

function encodeVec(bytes: Uint8Array, max: number, label: string) {
  if (bytes.length > max) throw new Error(`${label} exceeds its on-chain byte limit (${max} bytes).`)
  return Buffer.concat([u32Le(bytes.length), Buffer.from(bytes)])
}

class BinaryReader {
  offset = 8
  view: DataView
  bytes: Uint8Array

  constructor(bytes: Uint8Array, expectedDiscriminator: Buffer, label: string) {
    if (bytes.length < 8 || !expectedDiscriminator.every((b, i) => bytes[i] === b)) {
      throw new Error(`Invalid ${label} account.`)
    }
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  take(n: number) {
    const start = this.offset
    if (start + n > this.bytes.length) throw new Error('Truncated automation account.')
    this.offset += n
    return start
  }

  u8() { return this.view.getUint8(this.take(1)) }
  u16() { return this.view.getUint16(this.take(2), true) }
  u32() { return this.view.getUint32(this.take(4), true) }
  u64() { return this.view.getBigUint64(this.take(8), true) }
  i64() { return this.view.getBigInt64(this.take(8), true) }
  bool() {
    const v = this.u8()
    if (v > 1) throw new Error('Invalid boolean tag in automation account.')
    return v === 1
  }
  bytesN(n: number) { return this.bytes.subarray(this.take(n), this.offset) }
  key() { return toBase58(this.bytesN(32)) }
  optionKey() { return this.bool() ? this.key() : null }
  enum<T>(values: readonly T[]): T {
    const v = values[this.u8()]
    if (v === undefined) throw new Error('Invalid enum tag in automation account.')
    return v
  }
  string(max: number, allowEmpty = false) {
    const len = this.u32()
    if ((!allowEmpty && !len) || len > max) throw new Error('Invalid automation string field length.')
    return utf8Decoder.decode(this.bytesN(len))
  }
  vec(max: number) {
    const len = this.u32()
    if (len > max) throw new Error('Invalid automation byte-vector length.')
    return new Uint8Array(this.bytesN(len))
  }
}

export function deriveProgramDataAddress(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE_PROGRAM_ID)[0]
}

export function deriveRegisteredDeployerPda(comfiProgram: PublicKey, deployer: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('automation_deployer'), deployer.toBuffer()], comfiProgram)[0]
}

export function deriveProviderDeployerPda(providerProgram: PublicKey, authority: PublicKey, deployerSeed: Uint8Array): PublicKey {
  if (deployerSeed.length !== 32) throw new Error('Deployer seed must be 32 bytes.')
  return PublicKey.findProgramAddressSync([Buffer.from('deployer'), authority.toBuffer(), Buffer.from(deployerSeed)], providerProgram)[0]
}

export function deriveProviderAutomationPda(providerProgram: PublicKey, parentDeployer: PublicKey, parentPool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('automation'), parentDeployer.toBuffer(), parentPool.toBuffer()], providerProgram)[0]
}

export function deriveInstanceAuthorityPda(implementationProgram: PublicKey, instance: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('automation_authority'), instance.toBuffer()], implementationProgram)
}

export function deriveInstallationPda(comfiProgram: PublicKey, pool: PublicKey, instance: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('automation_installation'), pool.toBuffer(), instance.toBuffer()], comfiProgram)[0]
}

export function deriveDispatchAuthorityPda(comfiProgram: PublicKey, installation: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('automation_dispatch'), installation.toBuffer()], comfiProgram)[0]
}

export function deriveProposalSpecPda(comfiProgram: PublicKey, pool: PublicKey, specHash: Uint8Array): PublicKey {
  if (specHash.length !== 32) throw new Error('Automation spec hash must be 32 bytes.')
  return PublicKey.findProgramAddressSync([Buffer.from('automation_spec'), pool.toBuffer(), Buffer.from(specHash)], comfiProgram)[0]
}

export function deriveAutomationVaultPda(comfiProgram: PublicKey, pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('automation_vault'), pool.toBuffer()], comfiProgram)[0]
}

export function deriveAutomationSettlementPda(comfiProgram: PublicKey, installation: PublicKey, generation: bigint, requestId: Uint8Array): PublicKey {
  if (requestId.length !== 32) throw new Error('Request ID must be 32 bytes.')
  return PublicKey.findProgramAddressSync(
    [Buffer.from('automation_settlement'), installation.toBuffer(), u64Le(generation), Buffer.from(requestId)],
    comfiProgram,
  )[0]
}

export function decodeAutomationDeployerHeader(address: string, deployerProgram: string, data: Uint8Array): AutomationDeployerAccount {
  new PublicKey(address)
  new PublicKey(deployerProgram)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.AutomationDeployer, 'automation deployer')
  const interfaceVersion = r.u16()
  if (interfaceVersion !== 1) throw new Error(`Unsupported automation deployer interface version: ${interfaceVersion}`)
  return {
    address,
    deployerProgram,
    interfaceVersion,
    authority: r.key(),
    implementationProgram: r.key(),
    typeId: r.string(64),
    title: r.string(80),
    description: r.string(160),
  }
}

export function decodeAutomationHeader(address: string, implementationProgram: string, data: Uint8Array): AutomationInstanceAccount {
  const instanceKey = new PublicKey(address)
  const implKey = new PublicKey(implementationProgram)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.Automation, 'automation instance')
  const interfaceVersion = r.u16()
  if (interfaceVersion !== 1) throw new Error(`Unsupported automation instance interface version: ${interfaceVersion}`)
  const parentPool = r.key()
  const parentDeployer = r.key()
  const deployerProgram = r.key()
  const authorityBump = r.u8()
  const [authority, canonicalBump] = deriveInstanceAuthorityPda(implKey, instanceKey)
  if (authorityBump !== canonicalBump) throw new Error('Non-canonical automation authority bump.')
  const installed = r.bool()
  const configRevision = r.u64()
  const configHashHex = Buffer.from(r.bytesN(32)).toString('hex')
  return {
    address,
    implementationProgram,
    interfaceVersion,
    parentPool,
    parentDeployer,
    deployerProgram,
    authority: authority.toBase58(),
    authorityBump,
    installed,
    configRevision,
    configHashHex,
  }
}

export function formatConfigBytes(bytes: Uint8Array): string {
  if (!bytes.length) return '{}'
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return `0x${Buffer.from(bytes).toString('hex')}`
  }
}

export function decodeRegisteredDeployer(address: string, data: Uint8Array): RegisteredAutomationDeployer {
  new PublicKey(address)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.RegisteredAutomationDeployer, 'registered automation deployer')
  const listed = r.bool()
  const deployer = r.key()
  const deployerProgram = r.key()
  const implementationProgram = r.key()
  const authority = r.key()
  const interfaceVersion = r.u16()
  const approvedDeploymentSlot = r.u64()
  const typeId = r.string(64)
  const title = r.string(80)
  const description = r.string(160)
  const defaultConfigBytes = r.vec(384)
  r.u8() // bump
  return {
    address,
    listed,
    deployer,
    deployerProgram,
    implementationProgram,
    authority,
    interfaceVersion,
    approvedDeploymentSlot,
    typeId,
    title,
    description,
    defaultConfigBytes,
    defaultConfigJson: formatConfigBytes(defaultConfigBytes),
  }
}

export function decodeAutomationInstallation(address: string, data: Uint8Array): AutomationInstallation {
  new PublicKey(address)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.AutomationInstallation, 'automation installation')
  const pool = r.key()
  const parentDeployer = r.key()
  const deployerProgram = r.key()
  const implementationProgram = r.key()
  const instance = r.key()
  const instanceAuthority = r.key()
  const dispatchAuthorityBump = r.u8()
  const status = r.enum(['Prepared', 'Active', 'Uninstalled'] as const)
  const approvedDeploymentSlot = r.u64()
  const programUpgradeAuthority = r.optionKey()
  const generation = r.u64()
  const configRevision = r.u64()
  const configHashHex = Buffer.from(r.bytesN(32)).toString('hex')
  const policyRevision = r.u64()
  const governance: AutomationGovernanceConfig = {
    voteThreshold: r.u32(),
    timelockSeconds: r.i64(),
    deadlineCycles: r.u64(),
    executionMode: r.enum(['on_deadline', 'threshold_met'] as const),
    maxPendingProposals: r.u16(),
    pendingProposals: r.u16(),
    proposalRentPayer: r.key(),
  }
  const policy: AutomationSolPolicy = {
    recipient: r.key(),
    startTs: r.i64(),
    expiryTs: r.i64(),
    lifetimeCapLamports: r.u64(),
    lifetimeDrawnLamports: r.u64(),
    perDrawCapLamports: r.u64(),
    windowSeconds: r.i64(),
    windowCapLamports: r.u64(),
    windowStartTs: r.i64(),
    windowDrawnLamports: r.u64(),
  }
  const originatingProposal = r.key()
  r.u8() // bump
  return {
    address,
    pool,
    parentDeployer,
    deployerProgram,
    implementationProgram,
    instance,
    instanceAuthority,
    dispatchAuthorityBump,
    status,
    approvedDeploymentSlot,
    programUpgradeAuthority,
    generation,
    configRevision,
    configHashHex,
    policyRevision,
    governance,
    policy,
    originatingProposal,
  }
}

export function decodePoolAutomationVault(address: string, totalLamports: bigint, data: Uint8Array): PoolAutomationVault {
  new PublicKey(address)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.PoolAutomationVault, 'pool automation vault')
  const pool = r.key()
  const creditedLamports = r.u64()
  const rentReserveLamports = r.u64()
  const creditedClosureRecipient = r.key()
  const rentClosureRecipient = r.key()
  const unsolicitedClosureRecipient = r.key()
  const recipientsConfigured = r.bool()
  r.u8()
  const aboveReserve = totalLamports > rentReserveLamports ? totalLamports - rentReserveLamports : 0n
  const spendableLamports = creditedLamports < aboveReserve ? creditedLamports : aboveReserve
  const afterCredited = totalLamports > creditedLamports ? totalLamports - creditedLamports : 0n
  const unsolicitedLamports = afterCredited > rentReserveLamports ? afterCredited - rentReserveLamports : 0n
  return {
    address,
    pool,
    totalLamports,
    creditedLamports,
    rentReserveLamports,
    unsolicitedLamports,
    spendableLamports,
    creditedClosureRecipient,
    rentClosureRecipient,
    unsolicitedClosureRecipient,
    recipientsConfigured,
  }
}

export function decodeAutomationProposalSpec(address: string, data: Uint8Array): AutomationProposalSpec {
  new PublicKey(address)
  const r = new BinaryReader(data, AUTOMATION_DISCRIMINATORS.AutomationProposalSpec, 'automation proposal spec')
  const pool = r.key()
  const specHashHex = Buffer.from(r.bytesN(32)).toString('hex')
  const kind = r.enum(['Install', 'Configure', 'Invoke', 'ConfigureVault'] as const)
  const installation = r.key()
  const expectedGeneration = r.u64()
  const expectedConfigRevision = r.u64()
  const approvedDeploymentSlot = r.u64()
  const expiresAt = r.i64()
  const updateConfig = r.bool()
  const configBytes = r.vec(384)
  const policy: AutomationPolicyArgs | null = r.bool()
    ? {
        recipient: r.key(),
        startTs: r.i64(),
        expiryTs: r.i64(),
        lifetimeCapLamports: r.u64(),
        perDrawCapLamports: r.u64(),
        windowSeconds: r.i64(),
        windowCapLamports: r.u64(),
      }
    : null
  const governance: AutomationGovernanceArgs | null = r.bool()
    ? {
        voteThreshold: r.u32(),
        timelockSeconds: r.i64(),
        deadlineCycles: r.u64(),
        executionMode: r.enum(['on_deadline', 'threshold_met'] as const),
        maxPendingProposals: r.u16(),
        proposalRentPayer: r.key(),
      }
    : null
  const callCount = r.u32()
  if (callCount > 4) throw new Error('Automation proposal spec exceeds maximum call count.')
  const calls: AutomationCallSpec[] = []
  for (let i = 0; i < callCount; i++) {
    const instructionData = r.vec(384)
    const accCount = r.u32()
    if (accCount > 12) throw new Error('Automation call exceeds maximum account count.')
    const accounts: { pubkey: string; isWritable: boolean }[] = []
    for (let j = 0; j < accCount; j++) {
      accounts.push({ pubkey: r.key(), isWritable: r.bool() })
    }
    calls.push({ instructionData, accounts })
  }
  const vaultRecipients: AutomationVaultRecipientsArgs | null = r.bool()
    ? {
        creditedClosureRecipient: r.key(),
        rentClosureRecipient: r.key(),
        unsolicitedClosureRecipient: r.key(),
      }
    : null
  r.u8()
  return {
    address,
    pool,
    specHashHex,
    spec: {
      kind,
      installation,
      expectedGeneration,
      expectedConfigRevision,
      approvedDeploymentSlot,
      expiresAt,
      updateConfig,
      configBytes,
      policy,
      governance,
      calls,
      vaultRecipients,
    },
  }
}

export function encodeProposalSpecArgs(spec: AutomationProposalSpecArgs): Buffer {
  const kindTag = ['Install', 'Configure', 'Invoke', 'ConfigureVault'].indexOf(spec.kind)
  if (kindTag < 0) throw new Error('Invalid automation spec kind.')
  const parts: Buffer[] = [
    Buffer.from([kindTag]),
    new PublicKey(spec.installation).toBuffer(),
    u64Le(spec.expectedGeneration),
    u64Le(spec.expectedConfigRevision),
    u64Le(spec.approvedDeploymentSlot),
    u64Le(spec.expiresAt, true),
    Buffer.from([spec.updateConfig ? 1 : 0]),
    encodeVec(spec.configBytes, 384, 'Automation configuration'),
  ]
  if (spec.policy) {
    parts.push(
      Buffer.from([1]),
      new PublicKey(spec.policy.recipient).toBuffer(),
      u64Le(spec.policy.startTs, true),
      u64Le(spec.policy.expiryTs, true),
      u64Le(spec.policy.lifetimeCapLamports),
      u64Le(spec.policy.perDrawCapLamports),
      u64Le(spec.policy.windowSeconds, true),
      u64Le(spec.policy.windowCapLamports),
    )
  } else {
    parts.push(Buffer.from([0]))
  }

  if (spec.governance) {
    if (!['on_deadline', 'threshold_met'].includes(spec.governance.executionMode)) {
      throw new Error('Invalid automation governance execution mode.')
    }
    parts.push(
      Buffer.from([1]),
      u32Le(spec.governance.voteThreshold),
      u64Le(spec.governance.timelockSeconds, true),
      u64Le(spec.governance.deadlineCycles),
      Buffer.from([spec.governance.executionMode === 'threshold_met' ? 1 : 0]),
      u16Le(spec.governance.maxPendingProposals),
      new PublicKey(spec.governance.proposalRentPayer).toBuffer(),
    )
  } else {
    parts.push(Buffer.from([0]))
  }

  if (spec.calls.length > 4) throw new Error('Automation call batch cannot exceed 4 calls.')
  parts.push(u32Le(spec.calls.length))
  for (const call of spec.calls) {
    if (!call.instructionData.length) throw new Error('Automation call instruction data cannot be empty.')
    parts.push(encodeVec(call.instructionData, 384, 'Automation call data'))
    parts.push(u32Le(call.accounts.length))
    for (const acc of call.accounts) {
      parts.push(new PublicKey(acc.pubkey).toBuffer(), Buffer.from([acc.isWritable ? 1 : 0]))
    }
  }

  if (spec.vaultRecipients) {
    parts.push(
      Buffer.from([1]),
      new PublicKey(spec.vaultRecipients.creditedClosureRecipient).toBuffer(),
      new PublicKey(spec.vaultRecipients.rentClosureRecipient).toBuffer(),
      new PublicKey(spec.vaultRecipients.unsolicitedClosureRecipient).toBuffer(),
    )
  } else {
    parts.push(Buffer.from([0]))
  }

  return Buffer.concat(parts)
}

export async function hashProposalSpecArgs(spec: AutomationProposalSpecArgs): Promise<Buffer> {
  const encoded = encodeProposalSpecArgs(spec)
  return Buffer.from(await crypto.subtle.digest('SHA-256', Uint8Array.from(encoded)))
}

export async function inspectProgramDeployment(connection: Connection, implementationProgram: PublicKey): Promise<ProgramDeploymentInspection> {
  const progInfo = await connection.getAccountInfo(implementationProgram, 'confirmed')
  if (!progInfo || !progInfo.executable) {
    throw new Error(`Implementation program ${implementationProgram.toBase58()} is missing or not executable on this network.`)
  }
  if (progInfo.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID)) {
    const programData = deriveProgramDataAddress(implementationProgram)
    const pdInfo = await connection.getAccountInfo(programData, 'confirmed')
    if (!pdInfo || !pdInfo.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID) || pdInfo.data.length < 45) {
      throw new Error(`Upgradeable ProgramData account missing or malformed for ${implementationProgram.toBase58()}.`)
    }
    const view = new DataView(pdInfo.data.buffer, pdInfo.data.byteOffset, pdInfo.data.byteLength)
    if (view.getUint32(0, true) !== 3) throw new Error('Invalid ProgramData state tag.')
    const deployedSlot = view.getBigUint64(4, true)
    const optTag = pdInfo.data[12]
    if (optTag > 1) throw new Error('Invalid ProgramData authority tag.')
    const upgradeAuthority = optTag === 1 ? new PublicKey(pdInfo.data.subarray(13, 45)).toBase58() : null
    return { programData, deployedSlot, upgradeAuthority }
  }
  if (progInfo.owner.equals(BPF_LOADER_V2_PROGRAM_ID)) {
    return { programData: null, deployedSlot: 0n, upgradeAuthority: null }
  }
  throw new Error(`Unsupported program loader owner ${progInfo.owner.toBase58()}.`)
}

function optionalMeta(programForNone: PublicKey, key: PublicKey | null | undefined): AccountMeta {
  return { pubkey: key ?? programForNone, isSigner: false, isWritable: false }
}

export async function prepareDeployerPublication(
  comfiProgram: PublicKey,
  providerProgram: PublicKey,
  authority: PublicKey,
  draft: AutomationDraft,
  options: {
    listed: boolean
    serviceAuthority?: PublicKey
    implementationProgramData?: PublicKey | null
  },
) {
  const prepared = automationDeployers.prepare(draft)
  const defaultConfig = automationDeployers.encodeConfig(prepared.typeId, prepared.config)
  const serviceAuthority = options.serviceAuthority ?? authority
  const seedPayload = Buffer.concat([
    encodeString(prepared.typeId, 64, 'Automation type'),
    encodeString(prepared.title, 80, 'Title'),
    encodeString(prepared.description, 160, 'Description'),
    serviceAuthority.toBuffer(),
    encodeVec(defaultConfig, 384, 'Automation configuration'),
  ])
  const deployerSeed = Buffer.from(await crypto.subtle.digest('SHA-256', Uint8Array.from(seedPayload)))
  const deployerAddress = deriveProviderDeployerPda(providerProgram, authority, deployerSeed)
  const catalogAddress = deriveRegisteredDeployerPda(comfiProgram, deployerAddress)

  const createDeployerIx = new TransactionInstruction({
    programId: providerProgram,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: deployerAddress, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      AUTOMATION_INSTRUCTIONS.provider_create_deployer,
      deployerSeed,
      encodeString(prepared.typeId, 64, 'Automation type'),
      encodeString(prepared.title, 80, 'Title'),
      encodeString(prepared.description, 160, 'Description'),
      serviceAuthority.toBuffer(),
    ]),
  })

  const publishCatalogIx = new TransactionInstruction({
    programId: comfiProgram,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: deployerAddress, isSigner: false, isWritable: false },
      { pubkey: providerProgram, isSigner: false, isWritable: false },
      { pubkey: providerProgram, isSigner: false, isWritable: false },
      optionalMeta(comfiProgram, options.implementationProgramData),
      { pubkey: catalogAddress, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      AUTOMATION_INSTRUCTIONS.publish_automation_deployer,
      Buffer.from([options.listed ? 1 : 0]),
      encodeVec(defaultConfig, 384, 'Automation configuration'),
    ]),
  })

  return {
    deployerAddress,
    catalogAddress,
    deployerSeed,
    defaultConfig,
    createDeployerInstruction: createDeployerIx,
    publishCatalogInstruction: publishCatalogIx,
    matches(entry: RegisteredAutomationDeployer) {
      return (
        entry.address === catalogAddress.toBase58() &&
        entry.deployer === deployerAddress.toBase58() &&
        entry.deployerProgram === providerProgram.toBase58() &&
        entry.implementationProgram === providerProgram.toBase58() &&
        entry.authority === authority.toBase58() &&
        entry.listed === options.listed &&
        entry.typeId === prepared.typeId &&
        entry.title === prepared.title &&
        entry.description === prepared.description &&
        entry.defaultConfigJson === formatConfigBytes(defaultConfig)
      )
    },
  }
}

export function buildDeployProviderInstanceInstruction(
  providerProgram: PublicKey,
  comfiProgram: PublicKey,
  payer: PublicKey,
  parentDeployer: PublicKey,
  parentPool: PublicKey,
) {
  const instance = deriveProviderAutomationPda(providerProgram, parentDeployer, parentPool)
  const [instanceAuthority] = deriveInstanceAuthorityPda(providerProgram, instance)
  const instruction = new TransactionInstruction({
    programId: providerProgram,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: parentDeployer, isSigner: false, isWritable: true },
      { pubkey: parentPool, isSigner: false, isWritable: false },
      { pubkey: instance, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      AUTOMATION_INSTRUCTIONS.provider_deploy_automation,
      comfiProgram.toBuffer(),
    ]),
  })
  return { instance, instanceAuthority, instruction }
}

export function buildPrepareInstallationInstruction(
  comfiProgram: PublicKey,
  payer: PublicKey,
  pool: PublicKey,
  deployer: PublicKey,
  deployerProgram: PublicKey,
  implementationProgram: PublicKey,
  implementationProgramData: PublicKey | null,
  instance: PublicKey,
) {
  const installation = deriveInstallationPda(comfiProgram, pool, instance)
  const instruction = new TransactionInstruction({
    programId: comfiProgram,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: false },
      { pubkey: deployer, isSigner: false, isWritable: false },
      { pubkey: deployerProgram, isSigner: false, isWritable: false },
      { pubkey: implementationProgram, isSigner: false, isWritable: false },
      optionalMeta(comfiProgram, implementationProgramData),
      { pubkey: instance, isSigner: false, isWritable: false },
      { pubkey: installation, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(AUTOMATION_INSTRUCTIONS.prepare_automation_installation),
  })
  return { installation, instruction }
}

export async function buildStageAutomationSpecInstruction(
  comfiProgram: PublicKey,
  payer: PublicKey,
  pool: PublicKey,
  spec: AutomationProposalSpecArgs,
) {
  const specBytes = encodeProposalSpecArgs(spec)
  const specHash = Buffer.from(await crypto.subtle.digest('SHA-256', Uint8Array.from(specBytes)))
  const specAddress = deriveProposalSpecPda(comfiProgram, pool, specHash)
  const instruction = new TransactionInstruction({
    programId: comfiProgram,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: false },
      { pubkey: specAddress, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      AUTOMATION_INSTRUCTIONS.stage_automation_spec,
      specHash,
      specBytes,
    ]),
  })
  return { specHash, specHashHex: specHash.toString('hex'), specAddress, instruction }
}

export function buildFundAutomationVaultInstruction(
  comfiProgram: PublicKey,
  funder: PublicKey,
  pool: PublicKey,
  amountLamports: bigint,
) {
  if (amountLamports <= 0n) throw new Error('Funding amount must be positive.')
  const vault = deriveAutomationVaultPda(comfiProgram, pool)
  return new TransactionInstruction({
    programId: comfiProgram,
    keys: [
      { pubkey: funder, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([AUTOMATION_INSTRUCTIONS.fund_automation_vault, u64Le(amountLamports)]),
  })
}

export function buildFinalizeAutomationVaultClosureInstruction(
  comfiProgram: PublicKey,
  pool: PublicKey,
  vault: Pick<PoolAutomationVault, 'address' | 'creditedClosureRecipient' | 'rentClosureRecipient' | 'unsolicitedClosureRecipient'>,
) {
  return new TransactionInstruction({
    programId: comfiProgram,
    keys: [
      { pubkey: pool, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(vault.address), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(vault.creditedClosureRecipient), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(vault.rentClosureRecipient), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(vault.unsolicitedClosureRecipient), isSigner: false, isWritable: true },
    ],
    data: Buffer.from(AUTOMATION_INSTRUCTIONS.finalize_automation_vault_closure),
  })
}

export async function fetchRegisteredDeployer(connection: Connection, comfiProgram: PublicKey, address: PublicKey) {
  const account = await connection.getAccountInfo(address, 'confirmed')
  if (!account) return null
  if (!account.owner.equals(comfiProgram)) throw new Error('Registered automation deployer belongs to another program.')
  return decodeRegisteredDeployer(address.toBase58(), account.data)
}

export async function fetchAutomationDeployerAccount(connection: Connection, address: PublicKey) {
  const account = await connection.getAccountInfo(address, 'confirmed')
  if (!account) return null
  return decodeAutomationDeployerHeader(address.toBase58(), account.owner.toBase58(), account.data)
}

export async function fetchPublishedDeployers(connection: Connection, comfiProgram: PublicKey) {
  const accounts = await connection.getProgramAccounts(comfiProgram, {
    commitment: 'confirmed',
    filters: [{
      memcmp: {
        offset: 0,
        bytes: toBase58(Buffer.concat([AUTOMATION_DISCRIMINATORS.RegisteredAutomationDeployer, Buffer.from([1])])),
      },
    }],
  })
  return accounts.map(({ pubkey, account }) => decodeRegisteredDeployer(pubkey.toBase58(), account.data))
}

export function searchPublishedDeployers(items: readonly RegisteredAutomationDeployer[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return items
    .filter(item => item.listed && terms.every(term =>
      [item.title, item.description, item.typeId, item.authority, item.deployer, item.implementationProgram, item.address]
        .some(field => field.toLowerCase().includes(term)),
    ))
    .sort((a, b) => a.title.localeCompare(b.title) || a.deployer.localeCompare(b.deployer))
}

export async function fetchPoolInstallations(connection: Connection, comfiProgram: PublicKey, pool: PublicKey) {
  const accounts = await connection.getProgramAccounts(comfiProgram, {
    commitment: 'confirmed',
    filters: [
      { memcmp: { offset: 0, bytes: toBase58(AUTOMATION_DISCRIMINATORS.AutomationInstallation) } },
      { memcmp: { offset: 8, bytes: pool.toBase58() } },
    ],
  })
  return accounts.map(({ pubkey, account }) => decodeAutomationInstallation(pubkey.toBase58(), account.data))
}

export async function fetchAutomationInstallation(connection: Connection, comfiProgram: PublicKey, address: PublicKey) {
  const account = await connection.getAccountInfo(address, 'confirmed')
  if (!account) return null
  if (!account.owner.equals(comfiProgram)) throw new Error('Automation installation belongs to another program.')
  return decodeAutomationInstallation(address.toBase58(), account.data)
}

export async function fetchAutomationProposalSpec(connection: Connection, comfiProgram: PublicKey, address: PublicKey) {
  const account = await connection.getAccountInfo(address, 'confirmed')
  if (!account) return null
  if (!account.owner.equals(comfiProgram)) throw new Error('Automation proposal spec belongs to another program.')
  return decodeAutomationProposalSpec(address.toBase58(), account.data)
}

export async function fetchPoolAutomationVault(connection: Connection, comfiProgram: PublicKey, pool: PublicKey) {
  const vaultAddress = deriveAutomationVaultPda(comfiProgram, pool)
  const account = await connection.getAccountInfo(vaultAddress, 'confirmed')
  if (!account) return null
  if (!account.owner.equals(comfiProgram)) throw new Error('Automation vault belongs to another program.')
  return decodePoolAutomationVault(vaultAddress.toBase58(), BigInt(account.lamports), account.data)
}

export async function authorAutomation(typeId: string, prompt: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch('/api/automations/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ typeId, prompt }),
    signal,
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('AI authoring service is unavailable.')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? 'AI authoring failed.')
  return result.draft
}
