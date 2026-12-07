import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AutomationDraft } from '../src/automation-deployers.ts'

type AuthoringOptions = {
  apiKey?: string
  model?: string
  request?: typeof fetch
}

export const automationDraftPath: '/api/automations/draft'
export function createAutomationAuthor(options: AuthoringOptions): (input: unknown) => Promise<AutomationDraft>
export function createAutomationAuthoringMiddleware(options: AuthoringOptions): (request: IncomingMessage, response: ServerResponse) => Promise<void>
