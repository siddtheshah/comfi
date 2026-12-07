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
}

export interface AutomationDeployer {
  readonly typeId: string
  readonly authoringInstructions: string
  getMetadata(): AutomationDeployerMetadata
  prepare(config: Record<string, unknown>): Record<string, unknown>
}

const encoder = new TextEncoder()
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

  getMetadata(id: string): AutomationDeployerMetadata | undefined {
    return this.deployers.get(id)?.getMetadata()
  }

  prepare(input: unknown): AutomationDraft {
    const draft = record(input, 'Automation draft')
    const id = typeId(draft.typeId)
    const deployer = this.get(id)
    const config = deployer.prepare(record(draft.config, 'Automation configuration'))
    text(JSON.stringify(config), 'Automation configuration', 384)
    return { typeId: id, title: text(draft.title, 'Title', 80), description: text(draft.description, 'Description', 160), config }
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
    provider: 'ComFi',
    description: 'Configures a recurring venue reservation with a weekly UTC start time, duration, and price.',
  }),
  prepare: prepareBooking,
}

const receiptReward: AutomationDeployer = {
  typeId: 'comfi/receipt-reward@1',
  authoringInstructions: 'Configuration fields: category (string, 48 UTF-8 bytes), reviewInstructions (string, 120 UTF-8 bytes), rewardLamports and minimumReceiptLamports (positive integers).',
  getMetadata: () => ({
    label: 'Receipt reward',
    provider: 'ComFi',
    description: 'Configures a fixed reward for approved receipts that match a category and minimum amount.',
  }),
  prepare: prepareReceiptReward,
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
