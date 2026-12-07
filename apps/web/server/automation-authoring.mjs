import { automationDeployers } from '../src/automation-deployers.ts'

export const automationDraftPath = '/api/automations/draft'

export function createAutomationAuthor({ apiKey, model = 'gpt-5-mini', request = fetch }) {
  return async ({ typeId, prompt } = {}) => {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000) {
      throw new AuthoringError(400, 'Enter an automation request of 1–2000 characters.')
    }
    const deployer = automationDeployers.types().find(candidate => candidate.typeId === typeId)
    if (!deployer) throw new AuthoringError(400, 'Choose a registered automation type.')
    if (!apiKey) throw new AuthoringError(503, 'AI authoring needs a server configured with an OpenAI API key.')
    try {
      const response = await request('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          model,
          store: false,
          instructions: [
            'Write a ComFi automation manifest as one JSON object with keys typeId, title, description, and config.',
            `The typeId must be ${deployer.typeId}. Title is at most 80 UTF-8 bytes, description at most 160, and serialized config at most 384.`,
            deployer.authoringInstructions,
            'Return configuration data only. Use no other fields. The user will review and approve the result.',
          ].join(' '),
          input: prompt,
          text: { format: { type: 'json_object' } },
          max_output_tokens: 2048,
        }),
      })
      if (!response.ok) throw new Error(`OpenAI returned HTTP ${response.status}.`)
      const result = await response.json()
      if (result.status !== 'completed') throw new Error('The model response was incomplete.')
      const output = result.output.flatMap(item => item.type === 'message' ? item.content : [])
        .filter(item => item.type === 'output_text').map(item => item.text).join('')
      const draft = automationDeployers.prepare(JSON.parse(output))
      if (draft.typeId !== typeId) throw new Error('The model returned a different automation type.')
      return draft
    } catch (error) {
      throw new AuthoringError(502, 'AI authoring did not return a valid draft. Revise the request or try again.', { cause: error })
    }
  }
}

class AuthoringError extends Error {
  constructor(status, message, options) {
    super(message, options)
    this.status = status
  }
}

export function createAutomationAuthoringMiddleware(options) {
  const author = createAutomationAuthor(options)
  return async (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    try {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        throw new AuthoringError(405, 'Use POST to request an AI draft.')
      }
      const { origin, host } = req.headers
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (origin && origin !== `https://${host}` && origin !== `http://${host}`)) {
        throw new AuthoringError(403, 'AI draft requests must come from the ComFi app.')
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw new AuthoringError(415, 'Send an application/json request.')
      }
      const chunks = []
      let size = 0
      // Keep the HTTP stream open long enough to return the explicit 413.
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > 16_384) {
          req.resume()
          throw new AuthoringError(413, 'AI draft request is too large.')
        }
        chunks.push(chunk)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        throw new AuthoringError(400, 'Invalid AI draft JSON.')
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AuthoringError(400, 'Invalid AI draft request.')
      const draft = await author(body)
      res.end(JSON.stringify({ draft }))
    } catch (error) {
      res.statusCode = error instanceof AuthoringError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof AuthoringError ? error.message : 'AI authoring failed.' }))
    }
  }
}
