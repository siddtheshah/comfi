import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

const maxBytes = 16 * 1024
const validator = 'http://127.0.0.1:8899'

export function fixtureRpcUrl(url = validator) {
  if (![validator, validator + '/', 'http://localhost:8899', 'http://localhost:8899/'].includes(url)) {
    throw new Error('Testing console requires the local validator at ' + validator)
  }
  return validator
}

type Backend = Pick<typeof import('./localnet.js'), 'executeAction' | 'getPoolDetails' | 'getSystemStatus'>

export function consoleApi(password: string, backend: Backend) {
  if (!password) throw new Error('Missing testing console password')
  const expected = Buffer.from('Basic ' + Buffer.from('fixture:' + password).toString('base64'))

  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    function send(status: number, data: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    const { host, origin, authorization } = req.headers
    const { remoteAddress, localPort } = req.socket
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress ?? '')
    const allowedHost = ['localhost', '127.0.0.1', '[::1]'].some(name => host === name + ':' + localPort)
    // Same-origin browser GET requests often omit Origin. Writes must always supply it.
    if (!local || !allowedHost || ((origin !== undefined || req.method === 'POST') && origin !== 'http://' + host)) {
      return send(403, { error: 'Local console origin required.' })
    }

    res.setHeader('X-Frame-Options', 'DENY')
    const supplied = Buffer.from(authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="ComFi local fixtures"')
      return send(401, { error: 'Fixture credentials required.' })
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/api/')) return next()
      // A browser can reuse cached Basic credentials on cross-origin GETs without Origin.
      const site = req.headers['sec-fetch-site']
      if (site !== undefined && site !== 'same-origin') {
        return send(403, { error: 'Same-origin API requests required.' })
      }
      if (url.pathname === '/api/status' && req.method === 'GET') {
        return send(200, await backend.getSystemStatus())
      }
      if (url.pathname === '/api/pool-details' && req.method === 'GET') {
        const address = url.searchParams.get('address')
        if (!address) return send(400, { error: 'Missing pool address parameter.' })
        return send(200, await backend.getPoolDetails(address))
      }
      if (url.pathname !== '/api/action' || req.method !== 'POST') {
        return send(404, { error: 'Unknown testing API route.' })
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return send(415, { error: 'Expected application/json.' })
      }

      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        if (bytes > maxBytes) {
          res.setHeader('Connection', 'close')
          return send(413, { error: 'Request exceeds 16 KiB.' })
        }
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (typeof body?.action !== 'string' || !body.action.trim()) {
        return send(400, { error: 'Missing action field in request body.' })
      }
      const result = await backend.executeAction(body.action, body.payload ?? {})
      return send(200, { success: true, result })
    } catch (err) {
      return send(req.method === 'POST' ? 400 : 500, {
        success: false, error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
