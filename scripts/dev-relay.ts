#!/usr/bin/env node
/**
 * Dev relay server — wraps the shared relay with a standalone HTTP server
 * that includes CORS headers for cross-origin dev mode (Next.js on :3000).
 */
import * as http from 'http'
import * as path from 'path'
import * as fs from 'fs'
import { spawn } from 'child_process'
import { createRelay } from './relay'
import { DEFAULT_RELAY_PORT, DEV_WEB_ORIGIN_PATTERN } from '../extension/src/constants'

const IT2RUN_PATH = '/Applications/iTerm.app/Contents/Resources/it2run'

/** Spawn iterm-focus.py via it2run so iTerm provisions an ITERM2_COOKIE for it.
 *  Resolves with exit code + stderr for diagnostics. First call triggers a
 *  one-time macOS Automation permission prompt; subsequent calls run silently.
 *
 *  Prefers itermSessionId (O(1) iTerm session lookup) when available; falls
 *  back to cwd matching for non-iTerm terminals or older hooks. */
function focusItermSession(opts: { cwd?: string; itermSessionId?: string; sessionId?: string }): Promise<{ ok: boolean; code: number; stderr: string }> {
  return new Promise((resolve) => {
    const helper = path.join(__dirname, 'iterm-focus.py')
    if (!fs.existsSync(IT2RUN_PATH) || !fs.existsSync(helper)) {
      resolve({ ok: false, code: -1, stderr: `missing ${!fs.existsSync(IT2RUN_PATH) ? IT2RUN_PATH : helper}` })
      return
    }
    const args = [helper]
    if (opts.itermSessionId) { args.push('--iterm-session-id', opts.itermSessionId) }
    if (opts.cwd) { args.push('--cwd', opts.cwd) }
    if (opts.sessionId) { args.push('--session-id', opts.sessionId) }
    const child = spawn(IT2RUN_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (e) => resolve({ ok: false, code: -1, stderr: String(e) }))
    child.on('close', (code) => resolve({ ok: code === 0, code: code ?? -1, stderr }))
  })
}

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

    if (req.url === '/focus-terminal' && req.method === 'POST') {
      if (process.platform !== 'darwin') {
        res.writeHead(501, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'iTerm2 focus only supported on macOS' }))
        return
      }
      let body = ''
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString()
        if (body.length > 4096) { req.destroy() }
      })
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body) as { cwd?: string; sessionId?: string; itermSessionId?: string }
          if (!parsed.itermSessionId && !parsed.cwd) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'missing itermSessionId and cwd' }))
            return
          }
          const r = await focusItermSession(parsed)
          res.writeHead(r.ok ? 200 : 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(r))
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'invalid json' }))
        }
      })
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
