import type { IncomingMessage, ServerResponse } from 'node:http'

export const invitationPath: '/api/invitations'
export function createInvitationRelay(filename: string): {
  close(): void
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>
}
