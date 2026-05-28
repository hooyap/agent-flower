#!/usr/bin/env node
/**
 * Dev relay server — wraps the shared relay with a standalone HTTP server
 * that includes CORS headers for cross-origin dev mode (Next.js on :3000).
 */
import * as http from 'http'
import { createRelay } from './relay'
import { DEFAULT_RELAY_PORT, DEV_WEB_ORIGIN_PATTERN } from '../extension/src/constants'

async function main() {
  const workspace = process.argv[2] || process.cwd()

  const globalMode = process.env.AGENT_FLOW_GLOBAL === '1'

  console.log('Starting Agent Flow dev relay...\n')
  console.log(`Workspace: ${workspace}${globalMode ? ' [GLOBAL — watching all sessions on this machine]' : ''}`)

  const relay = await createRelay({ workspace, verbose: true, global: globalMode })

  const server = http.createServer((req, res) => {
    // Echo back the request Origin if it matches a localhost pattern, so
    // CORS survives Next.js picking a fallback port when 3000 is busy.
    const origin = req.headers.origin
    if (typeof origin === 'string' && DEV_WEB_ORIGIN_PATTERN.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.url === '/events') {
      return relay.handleSSE(req, res)
    }

    // GET /sessions/:id/events?after=N — historical events for one session.
    // Web clients call this on session switch to catch up without holding
    // the full event log themselves.
    const sessionEventsMatch = req.url && req.method === 'GET' && req.url.match(/^\/sessions\/([^/?]+)\/events(?:\?(.*))?$/)
    if (sessionEventsMatch) {
      const sessionId = decodeURIComponent(sessionEventsMatch[1])
      const params = new URLSearchParams(sessionEventsMatch[2] || '')
      const afterSeq = Number(params.get('after') || '0') || 0
      const result = relay.getSessionEvents(sessionId, afterSeq)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
      return
    }

    if (req.url === '/permission-response' && req.method === 'POST') {
      let body = ''
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString()
        if (body.length > 4096) { req.destroy(); }
      })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as {
            requestId?: string
            decision?: { permissionDecision?: 'allow' | 'deny' | 'ask'; permissionDecisionReason?: string } | null
          }
          if (!parsed.requestId) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'missing requestId' }))
            return
          }
          const decision = parsed.decision && parsed.decision.permissionDecision
            ? { permissionDecision: parsed.decision.permissionDecision, permissionDecisionReason: parsed.decision.permissionDecisionReason }
            : null
          const ok = relay.resolvePermission(parsed.requestId, decision)
          res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok }))
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid json' }))
        }
      })
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('Agent Flow Dev Relay')
  })

  server.listen(DEFAULT_RELAY_PORT, '127.0.0.1', () => {
    console.log(`\nSSE relay on http://127.0.0.1:${DEFAULT_RELAY_PORT}/events`)
    console.log('Ready! Events will appear in the web app.')
  })

  function cleanup() {
    server.close()
    relay.dispose()
    process.exit(0)
  }
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)
}

main().catch(e => {
  console.error('Failed to start dev relay:', e)
  process.exit(1)
})
