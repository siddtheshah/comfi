export const REFERENCE_AUTOMATIONS_PROGRAM_ID = 'H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK'

export type AutomationDeployerSpec = {
  typeId: string
  title: string
  description: string
}

export type AutomationDeployerMetadata = {
  label: string
  provider: string
  description: string
  deployerProgramId: string
  implementationProgramId: string
}

export interface AutomationDeployer {
  readonly typeId: string
  getMetadata(): AutomationDeployerMetadata
  defaultConfig(): Record<string, unknown>
  prepare(config: Record<string, unknown>): Record<string, unknown>
  encodeConfig(config: Record<string, unknown>): Uint8Array
  decodeConfig(bytes: Uint8Array): Record<string, unknown>
  recommendedCycleCapUsdc(config: Record<string, unknown>): bigint
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const typePattern = /^[a-z](?:[a-z0-9-]*[a-z0-9])?\/[a-z](?:[a-z0-9-]*[a-z0-9])?@[1-9][0-9]*$/

export function validateAutomationText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value) || encoder.encode(value).length > max) {
    throw new Error(`${label} must contain 1–${max} UTF-8 bytes of valid text and no control characters.`)
  }
  return value
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`)
  return value as Record<string, unknown>
}

export function validateAutomationTypeId(value: unknown): string {
  const id = validateAutomationText(value, 'Automation type', 64)
  if (!typePattern.test(id)) throw new Error('Use a versioned automation type in provider/name@version format.')
  return id
}

export function prepareDeployerSpec(input: unknown): AutomationDeployerSpec {
  const spec = record(input, 'Automation deployer specification')
  return {
    typeId: validateAutomationTypeId(spec.typeId),
    title: validateAutomationText(spec.title, 'Title', 80),
    description: validateAutomationText(spec.description, 'Description', 160),
  }
}

export class AutomationDeployerFactory {
  private readonly deployers = new Map<string, AutomationDeployer>()

  register(deployer: AutomationDeployer): void {
    const id = validateAutomationTypeId(deployer.typeId)
    const meta = deployer.getMetadata()
    validateAutomationText(meta.deployerProgramId, 'Deployer program ID', 64)
    validateAutomationText(meta.implementationProgramId, 'Implementation program ID', 64)
    if (this.deployers.has(id)) throw new Error(`Automation deployer already registered for ${id}.`)
    this.deployers.set(id, deployer)
  }

  types(): AutomationDeployer[] {
    return [...this.deployers.values()]
  }

  get(id: string): AutomationDeployer {
    const deployer = this.deployers.get(id)
    if (!deployer) throw new Error(`No automation deployer registered for ${id}.`)
    return deployer
  }

  find(id: string): AutomationDeployer | undefined {
    return this.deployers.get(id)
  }

  getMetadata(id: string): AutomationDeployerMetadata | undefined {
    return this.deployers.get(id)?.getMetadata()
  }

  prepareConfig(id: string, input: unknown): Record<string, unknown> {
    const deployer = this.get(validateAutomationTypeId(id))
    const config = deployer.prepare(record(input, 'Automation configuration'))
    const encoded = deployer.encodeConfig(config)
    if (!encoded.length || encoded.length > 384) {
      throw new Error('Automation configuration must encode to 1–384 bytes.')
    }
    return config
  }

  encodeConfig(id: string, config: unknown): Uint8Array {
    const deployer = this.get(validateAutomationTypeId(id))
    const prepared = deployer.prepare(record(config, 'Automation configuration'))
    const encoded = deployer.encodeConfig(prepared)
    if (!encoded.length || encoded.length > 384) {
      throw new Error('Automation configuration must encode to 1–384 bytes.')
    }
    return encoded
  }

  decodeConfig(id: string, bytes: Uint8Array): Record<string, unknown> {
    const deployer = this.get(validateAutomationTypeId(id))
    return deployer.decodeConfig(bytes)
  }
}

function onlyFields(config: Record<string, unknown>, fields: readonly string[]) {
  if (Object.keys(config).some(field => !fields.includes(field))) throw new Error('Unsupported automation configuration field.')
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function encodeJsonConfig(prepareFn: (config: Record<string, unknown>) => Record<string, unknown>, config: Record<string, unknown>): Uint8Array {
  const normalized = prepareFn(config)
  const serialized = validateAutomationText(JSON.stringify(normalized), 'Automation configuration', 384)
  return encoder.encode(serialized)
}

function decodeJsonConfig(prepareFn: (config: Record<string, unknown>) => Record<string, unknown>, bytes: Uint8Array): Record<string, unknown> {
  if (!bytes.length || bytes.length > 384) throw new Error('Automation configuration must contain 1–384 bytes.')
  const parsed = JSON.parse(decoder.decode(bytes))
  return prepareFn(record(parsed, 'Automation configuration'))
}

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export function prepareBooking(config: Record<string, unknown>) {
  onlyFields(config, ['venue', 'weekday', 'startUtc', 'durationMinutes', 'priceUsdcAtomic', 'callerRewardUsdcAtomic'])
  const weekday = config.weekday
  if (typeof weekday !== 'string' || !weekdays.includes(weekday)) throw new Error('Select a full weekday name.')
  const startUtc = config.startUtc
  if (typeof startUtc !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startUtc)) throw new Error('Use a UTC start time in HH:MM format.')
  return {
    venue: validateAutomationText(config.venue, 'Venue', 80),
    weekday,
    startUtc,
    durationMinutes: integer(config.durationMinutes, 'Duration in minutes', 1, 1440),
    priceUsdcAtomic: integer(config.priceUsdcAtomic, 'Price in atomic USDC', 1, Number.MAX_SAFE_INTEGER),
    callerRewardUsdcAtomic: integer(config.callerRewardUsdcAtomic, 'Caller reward in atomic USDC', 0, Number.MAX_SAFE_INTEGER),
  }
}

export function nextBooking(config: Record<string, unknown>, now: Date) {
  const booking = prepareBooking(config)
  if (!Number.isFinite(now.getTime())) throw new Error('Booking date must be valid.')
  const [hour, minute] = booking.startUtc.split(':').map(Number)
  const start = new Date(now)
  start.setUTCHours(hour, minute, 0, 0)
  start.setUTCDate(start.getUTCDate() + (weekdays.indexOf(booking.weekday) + 8 - now.getUTCDay()) % 7)
  if (start < now) start.setUTCDate(start.getUTCDate() + 7)
  return {
    start,
    end: new Date(start.getTime() + booking.durationMinutes * 60_000),
    priceUsdcAtomic: booking.priceUsdcAtomic,
    callerRewardUsdcAtomic: booking.callerRewardUsdcAtomic,
  }
}

export function prepareReceiptReward(config: Record<string, unknown>) {
  onlyFields(config, ['category', 'reviewInstructions', 'rewardUsdcAtomic', 'minimumReceiptUsdcAtomic', 'callerRewardUsdcAtomic'])
  return {
    category: validateAutomationText(config.category, 'Receipt category', 48),
    reviewInstructions: validateAutomationText(config.reviewInstructions, 'Review instructions', 120),
    rewardUsdcAtomic: integer(config.rewardUsdcAtomic, 'Reward in atomic USDC', 1, Number.MAX_SAFE_INTEGER),
    minimumReceiptUsdcAtomic: integer(config.minimumReceiptUsdcAtomic, 'Minimum receipt in atomic USDC', 1, Number.MAX_SAFE_INTEGER),
    callerRewardUsdcAtomic: integer(config.callerRewardUsdcAtomic, 'Caller reward in atomic USDC', 0, Number.MAX_SAFE_INTEGER),
  }
}

export function previewReceiptReward(config: Record<string, unknown>, receipt: { category: string; amountUsdcAtomic: number; reviewerApproved: boolean }) {
  const rule = prepareReceiptReward(config)
  const amount = integer(receipt.amountUsdcAtomic, 'Receipt amount in atomic USDC', 0, Number.MAX_SAFE_INTEGER)
  return receipt.reviewerApproved === true && receipt.category === rule.category && amount >= rule.minimumReceiptUsdcAtomic
    ? rule.rewardUsdcAtomic
    : 0
}

const booking: AutomationDeployer = {
  typeId: 'comfi/weekly-booking@1',
  getMetadata: () => ({
    label: 'Weekly booking',
    provider: 'ComFi Reference Venue Provider',
    description: 'Deploys per-pool court booking automation instances funded in USDC with permissionless keeper cranks and shared venue slot reservations.',
    deployerProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
    implementationProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
  }),
  defaultConfig: () => ({
    venue: 'Riverside Tennis',
    weekday: 'Tuesday',
    startUtc: '23:00',
    durationMinutes: 60,
    priceUsdcAtomic: 2_000_000,
    callerRewardUsdcAtomic: 100_000,
  }),
  prepare: prepareBooking,
  encodeConfig: config => encodeJsonConfig(prepareBooking, config),
  decodeConfig: bytes => decodeJsonConfig(prepareBooking, bytes),
  recommendedCycleCapUsdc: config => {
    const prepared = prepareBooking(config)
    return (BigInt(prepared.priceUsdcAtomic) + BigInt(prepared.callerRewardUsdcAtomic)) * 4n
  },
}

const receiptReward: AutomationDeployer = {
  typeId: 'comfi/receipt-reward@1',
  getMetadata: () => ({
    label: 'Receipt reward',
    provider: 'ComFi Reference Rewards Provider',
    description: 'Deploys per-pool charity receipt reward automation instances that verify reviewer commitments and pay claimants and crankers in USDC atomically.',
    deployerProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
    implementationProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
  }),
  defaultConfig: () => ({
    category: 'Food pantry supplies',
    reviewInstructions: 'Confirm an itemized receipt and that the claimant made the purchase.',
    rewardUsdcAtomic: 1_000_000,
    minimumReceiptUsdcAtomic: 2_500_000,
    callerRewardUsdcAtomic: 100_000,
  }),
  prepare: prepareReceiptReward,
  encodeConfig: config => encodeJsonConfig(prepareReceiptReward, config),
  decodeConfig: bytes => decodeJsonConfig(prepareReceiptReward, bytes),
  recommendedCycleCapUsdc: config => {
    const prepared = prepareReceiptReward(config)
    return (BigInt(prepared.rewardUsdcAtomic) + BigInt(prepared.callerRewardUsdcAtomic)) * 5n
  },
}

export const automationDeployers = new AutomationDeployerFactory()
automationDeployers.register(booking)
automationDeployers.register(receiptReward)

export const sampleDeployers: readonly AutomationDeployerSpec[] = [
  {
    typeId: booking.typeId,
    title: 'Riverside Tennis Venue Deployer',
    description: 'Deploys court reservation automations for pools sharing Riverside Tennis venue slot inventory.',
  },
  {
    typeId: receiptReward.typeId,
    title: 'Charity Receipt Rewards Deployer',
    description: 'Deploys donor-governed receipt reward automations verified by accredited charity reviewers.',
  },
]
