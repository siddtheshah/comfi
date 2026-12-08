export const REFERENCE_AUTOMATIONS_PROGRAM_ID = 'H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK'

export type AutomationDraft = {
  typeId: string
  title: string
  description: string
  config: Record<string, unknown>
}

export type AutomationDeployerMetadata = {
  label: string
  provider: string
  description: string
  deployerProgramId: string
  implementationProgramId: string
}

export type AutomationDefaultPolicy = {
  lifetimeCapLamports: bigint
  perDrawCapLamports: bigint
  windowSeconds: bigint
  windowCapLamports: bigint
  durationSeconds: bigint
}

export interface AutomationDeployer {
  readonly typeId: string
  readonly authoringInstructions: string
  getMetadata(): AutomationDeployerMetadata
  prepare(config: Record<string, unknown>): Record<string, unknown>
  encodeConfig(config: Record<string, unknown>): Uint8Array
  decodeConfig(bytes: Uint8Array): Record<string, unknown>
  defaultPolicy(config: Record<string, unknown>): AutomationDefaultPolicy
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const typePattern = /^[a-z](?:[a-z0-9-]*[a-z0-9])?\/[a-z](?:[a-z0-9-]*[a-z0-9])?@[1-9][0-9]*$/

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value) || encoder.encode(value).length > max) {
    throw new Error(`${label} must contain 1–${max} UTF-8 bytes of valid text and no control characters.`)
  }
  return value
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`)
  return value as Record<string, unknown>
}

function typeId(value: unknown): string {
  const id = text(value, 'Automation type', 64)
  if (!typePattern.test(id)) throw new Error('Use a versioned automation type in provider/name@version format.')
  return id
}

export class AutomationDeployerFactory {
  private readonly deployers = new Map<string, AutomationDeployer>()

  register(deployer: AutomationDeployer): void {
    const id = typeId(deployer.typeId)
    const meta = deployer.getMetadata()
    text(meta.deployerProgramId, 'Deployer program ID', 64)
    text(meta.implementationProgramId, 'Implementation program ID', 64)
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

  prepare(input: unknown): AutomationDraft {
    const draft = record(input, 'Automation draft')
    const id = typeId(draft.typeId)
    const deployer = this.get(id)
    const config = deployer.prepare(record(draft.config, 'Automation configuration'))
    const encoded = deployer.encodeConfig(config)
    if (!encoded.length || encoded.length > 384) {
      throw new Error('Automation configuration must encode to 1–384 bytes.')
    }
    return {
      typeId: id,
      title: text(draft.title, 'Title', 80),
      description: text(draft.description, 'Description', 160),
      config,
    }
  }

  encodeConfig(id: string, config: Record<string, unknown>): Uint8Array {
    const deployer = this.get(typeId(id))
    const prepared = deployer.prepare(record(config, 'Automation configuration'))
    const encoded = deployer.encodeConfig(prepared)
    if (!encoded.length || encoded.length > 384) {
      throw new Error('Automation configuration must encode to 1–384 bytes.')
    }
    return encoded
  }

  decodeConfig(id: string, bytes: Uint8Array): Record<string, unknown> {
    const deployer = this.get(typeId(id))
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
  const serialized = text(JSON.stringify(normalized), 'Automation configuration', 384)
  return encoder.encode(serialized)
}

function decodeJsonConfig(prepareFn: (config: Record<string, unknown>) => Record<string, unknown>, bytes: Uint8Array): Record<string, unknown> {
  if (!bytes.length || bytes.length > 384) throw new Error('Automation configuration must contain 1–384 bytes.')
  const parsed = JSON.parse(decoder.decode(bytes))
  return prepareFn(record(parsed, 'Automation configuration'))
}

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export function prepareBooking(config: Record<string, unknown>) {
  onlyFields(config, ['venue', 'weekday', 'startUtc', 'durationMinutes', 'priceLamports'])
  const weekday = config.weekday
  if (typeof weekday !== 'string' || !weekdays.includes(weekday)) throw new Error('Select a full weekday name.')
  const startUtc = config.startUtc
  if (typeof startUtc !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startUtc)) throw new Error('Use a UTC start time in HH:MM format.')
  return {
    venue: text(config.venue, 'Venue', 80),
    weekday,
    startUtc,
    durationMinutes: integer(config.durationMinutes, 'Duration in minutes', 1, 1440),
    priceLamports: integer(config.priceLamports, 'Price in lamports', 1, Number.MAX_SAFE_INTEGER),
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
  return { start, end: new Date(start.getTime() + booking.durationMinutes * 60_000), priceLamports: booking.priceLamports }
}

export function prepareReceiptReward(config: Record<string, unknown>) {
  onlyFields(config, ['category', 'reviewInstructions', 'rewardLamports', 'minimumReceiptLamports'])
  return {
    category: text(config.category, 'Receipt category', 48),
    reviewInstructions: text(config.reviewInstructions, 'Review instructions', 120),
    rewardLamports: integer(config.rewardLamports, 'Reward in lamports', 1, Number.MAX_SAFE_INTEGER),
    minimumReceiptLamports: integer(config.minimumReceiptLamports, 'Minimum receipt in lamports', 1, Number.MAX_SAFE_INTEGER),
  }
}

export function previewReceiptReward(config: Record<string, unknown>, receipt: { category: string; amountLamports: number; reviewerApproved: boolean }) {
  const rule = prepareReceiptReward(config)
  const amount = integer(receipt.amountLamports, 'Receipt amount in lamports', 0, Number.MAX_SAFE_INTEGER)
  return receipt.reviewerApproved === true && receipt.category === rule.category && amount >= rule.minimumReceiptLamports
    ? rule.rewardLamports
    : 0
}

const booking: AutomationDeployer = {
  typeId: 'comfi/weekly-booking@1',
  authoringInstructions: 'Configuration fields: venue (string), weekday (full English weekday), startUtc (HH:MM UTC), durationMinutes (integer 1–1440), priceLamports (positive integer).',
  getMetadata: () => ({
    label: 'Weekly booking',
    provider: 'ComFi Reference Venue Provider',
    description: 'Deploys a per-pool court booking automation instance linked to a parent venue deployer that enforces shared slot reservations.',
    deployerProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
    implementationProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
  }),
  prepare: prepareBooking,
  encodeConfig: config => encodeJsonConfig(prepareBooking, config),
  decodeConfig: bytes => decodeJsonConfig(prepareBooking, bytes),
  defaultPolicy: config => {
    const prepared = prepareBooking(config)
    const price = BigInt(prepared.priceLamports)
    return {
      lifetimeCapLamports: price * 12n,
      perDrawCapLamports: price,
      windowSeconds: 604_800n,
      windowCapLamports: price,
      durationSeconds: 604_800n * 12n,
    }
  },
}

const receiptReward: AutomationDeployer = {
  typeId: 'comfi/receipt-reward@1',
  authoringInstructions: 'Configuration fields: category (string, 48 UTF-8 bytes), reviewInstructions (string, 120 UTF-8 bytes), rewardLamports and minimumReceiptLamports (positive integers).',
  getMetadata: () => ({
    label: 'Receipt reward',
    provider: 'ComFi Reference Rewards Provider',
    description: 'Deploys a per-pool charity receipt reward automation instance that verifies reviewer authority on its parent deployer and pays claimants atomically.',
    deployerProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
    implementationProgramId: REFERENCE_AUTOMATIONS_PROGRAM_ID,
  }),
  prepare: prepareReceiptReward,
  encodeConfig: config => encodeJsonConfig(prepareReceiptReward, config),
  decodeConfig: bytes => decodeJsonConfig(prepareReceiptReward, bytes),
  defaultPolicy: config => {
    const prepared = prepareReceiptReward(config)
    const reward = BigInt(prepared.rewardLamports)
    return {
      lifetimeCapLamports: reward * 10n,
      perDrawCapLamports: reward,
      windowSeconds: 0n,
      windowCapLamports: 0n,
      durationSeconds: 86_400n * 90n,
    }
  },
}

export const automationDeployers = new AutomationDeployerFactory()
automationDeployers.register(booking)
automationDeployers.register(receiptReward)

export const sampleAutomations: readonly AutomationDraft[] = [
  {
    typeId: booking.typeId,
    title: 'Weekly tennis court rental',
    description: 'Reserve a court at Riverside Tennis every Tuesday evening.',
    config: { venue: 'Riverside Tennis', weekday: 'Tuesday', startUtc: '23:00', durationMinutes: 60, priceLamports: 20_000_000 },
  },
  {
    typeId: receiptReward.typeId,
    title: 'Charity receipt rewards',
    description: 'Reward reviewed receipts for food pantry supplies.',
    config: { category: 'Food pantry supplies', reviewInstructions: 'Confirm an itemized receipt and that the claimant made the purchase.', rewardLamports: 10_000_000, minimumReceiptLamports: 25_000_000 },
  },
]
