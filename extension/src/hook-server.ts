import * as http from 'http'
import * as crypto from 'crypto'
import * as vscode from 'vscode'
import { AgentEvent, emitSubagentSpawn } from './protocol'
import {
  ORCHESTRATOR_NAME, PREVIEW_MAX, RESULT_MAX,
  SESSION_ID_DISPLAY, FAILED_RESULT_MAX, HOOK_MAX_BODY_SIZE,
  SUBAGENT_ID_SUFFIX_LENGTH, HOOK_SERVER_HOST, HOOK_SERVER_NOT_STARTED,
  generateSubagentFallbackName,
} from './constants'
import { summarizeInput, summarizeResult, extractFilePath, buildDiscovery } from './tool-summarizer'
import { estimateTokenCost } from './token-estimator'
import { createLogger } from './logger'

const log = createLogger('HookServer')

function headerToString(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0]
  return v
}

/**
 * Lightweight HTTP server that receives Claude Code hook events.
 *
 * Claude Code hooks POST JSON payloads for events like PreToolUse, PostToolUse,
 * SubagentStart, SubagentStop, SessionStart, Stop, etc.
 *
 * We transform these into AgentEvent format and emit them.
 */

/** Port 0 = let OS assign a random available port */

interface HookPayload {
  session_id: string
  transcript_path?: string
  cwd?: string
  hook_event_name: string
  // PreToolUse / PostToolUse
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_use_id?: string
  tool_response?: string | { content: string } | Array<{ text?: string }>
  // SubagentStart / SubagentStop
  agent_id?: string
  agent_type?: string
  agent_transcript_path?: string
  // Notification
  notification_type?: string
  message?: string
  title?: string
  // Generic
  [key: string]: unknown
}

/** Request to the relay for a permission decision. Listeners must resolve
 *  exactly once. Resolving with `null` means "no decision, let Claude Code
 *  use its default flow" (empty stdout, exit 0). Resolving with a JSON object
 *  writes that object to stdout as the hook's decision payload. */
export interface PermissionDecisionRequest {
  requestId: string
  sessionId: string
  toolName: string
  toolInput: Record<string, unknown> | undefined
  cwd: string | undefined
  /** iTerm2 session UUID inherited via ITERM_SESSION_ID env var by the hook
   *  process. Lets the iterm-focus helper jump straight to the right pane
   *  instead of guessing by cwd. Undefined for non-iTerm terminals. */
  itermSessionId: string | undefined
  /** TERM_PROGRAM env var ("iTerm.app", "Apple_Terminal", "WarpTerminal"…)
   *  — primarily a sanity check that we're talking to an iTerm session. */
  termProgram: string | undefined
  resolve: (decision: PermissionDecision | null) => void
}

export interface PermissionDecision {
  /** 'allow' = let the tool run silently, bypassing the default permission prompt.
   *  'deny'  = block the tool call.
   *  'ask'   = explicitly fall back to Claude Code's normal permission UI. */
  permissionDecision: 'allow' | 'deny' | 'ask'
  permissionDecisionReason?: string
}

/** Maximum time HookServer holds a PreToolUse response while waiting for a
 *  decision from the relay/web. Must be < the hook entry timeout configured
 *  in ~/.claude/settings.json (HOOK_TIMEOUT_S in setup.js) minus a safety
 *  margin, so we always end the response before Claude Code kills us. */
const PERMISSION_DECISION_TIMEOUT_MS = 25000

export class HookServer implements vscode.Disposable {
  private server: http.Server | null = null
  private port: number
  /** Per-session state — cleaned up on SessionEnd/Stop to prevent unbounded growth */
  private sessionState = new Map<string, {
    startTime: number
    agentNames: Map<string, string> // agent_id → friendly name
  }>()

  private readonly _onEvent = new vscode.EventEmitter<AgentEvent>()
  private readonly _onDecisionRequest = new vscode.EventEmitter<PermissionDecisionRequest>()

  readonly onEvent = this._onEvent.event
  /** Fires when a PreToolUse hook arrives. Listener (the relay) must call
   *  `request.resolve(decision | null)` exactly once, or the response will
   *  time out and Claude Code falls through to its default permission UI. */
  readonly onDecisionRequest = this._onDecisionRequest.event

  constructor(port?: number) {
    this.port = port ?? 0
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (req.method === 'POST') {
          let body = ''
          let oversized = false
          req.on('data', (chunk: Buffer) => {
            if (oversized) return
            body += chunk.toString()
            if (body.length > HOOK_MAX_BODY_SIZE) {
              oversized = true
              body = ''
              log.warn('Request body exceeded size limit, discarding')
            }
          })
          req.on('end', () => {
            if (oversized) {
              res.writeHead(200)
              res.end()
              return
            }
            let parsed: HookPayload | null = null
            try {
              const raw: unknown = JSON.parse(body)
              if (!raw || typeof raw !== 'object' || !('session_id' in raw) || !('hook_event_name' in raw)
                  || typeof (raw as HookPayload).session_id !== 'string'
                  || typeof (raw as HookPayload).hook_event_name !== 'string') {
                log.warn('Invalid hook payload: missing session_id or hook_event_name')
              } else {
                parsed = raw as HookPayload
              }
            } catch (e) {
              log.error('Failed to parse payload:', e)
            }

            if (!parsed) {
              res.writeHead(200)
              res.end()
              return
            }

            // PreToolUse with a wait-decision request: keep the response open,
            // ask the relay for a decision, write it back to Claude Code.
            const wantDecision = req.headers['x-hook-wait-decision'] === '1'
            if (parsed.hook_event_name === 'PreToolUse' && wantDecision) {
              const itermSessionId = headerToString(req.headers['x-iterm-session-id'])
              const termProgram = headerToString(req.headers['x-term-program'])
              this.handleHook(parsed)
              this.requestPermissionDecision(parsed, res, itermSessionId, termProgram)
              return
            }

            this.handleHook(parsed)
            // Default: observe-only, fire-and-forget.
            // Empty body = "success, no output" per Claude Code docs.
            // Returning JSON (even '{}') triggers schema parsing which can cause issues.
            res.writeHead(200)
            res.end()
          })
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('Agent Visualizer Hook Server')
        }
      })

      this.server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          // Another instance already owns this port — skip instead of incrementing
          // to a port nobody sends to. The session watcher handles all events via JSONL.
          log.info(`Port ${this.port} in use (another instance owns it) — skipping hook server`)
          this.server?.close()
          this.server = null
          resolve(HOOK_SERVER_NOT_STARTED)
        } else {
          reject(err)
        }
      })

      this.server.listen(this.port, HOOK_SERVER_HOST, () => {
        const addr = this.server!.address() as { port: number }
        this.port = addr.port
        log.info(`Listening on http://127.0.0.1:${this.port}`)
        resolve(this.port)
      })
    })
  }

  getPort(): number {
    return this.port
  }

  private getOrCreateSession(sessionId: string): { startTime: number; agentNames: Map<string, string> } {
    let state = this.sessionState.get(sessionId)
    if (!state) {
      state = { startTime: Date.now(), agentNames: new Map() }
      this.sessionState.set(sessionId, state)
    }
    return state
  }

  private elapsedSeconds(sessionId?: string): number {
    const startTime = sessionId ? (this.sessionState.get(sessionId)?.startTime ?? Date.now()) : Date.now()
    return (Date.now() - startTime) / 1000
  }

  private handleHook(payload: HookPayload): void {
    const eventName = payload.hook_event_name
    log.debug(eventName, payload.tool_name || payload.agent_type || '')

    switch (eventName) {
      case 'SessionStart':
        this.handleSessionStart(payload)
        break
      case 'PreToolUse':
        this.handlePreToolUse(payload)
        break
      case 'PostToolUse':
        this.handlePostToolUse(payload)
        break
      case 'PostToolUseFailure':
        this.handlePostToolUseFailure(payload)
        break
      case 'SubagentStart':
        this.handleSubagentStart(payload)
        break
      case 'SubagentStop':
        this.handleSubagentStop(payload)
        break
      case 'Notification':
        this.handleNotification(payload)
        break
      case 'Stop':
        this.handleStop(payload)
        break
      case 'SessionEnd':
        this.handleSessionEnd(payload)
        break
    }
  }

  private handleSessionStart(payload: HookPayload): void {
    this.getOrCreateSession(payload.session_id)

    this.emit({
      time: 0,
      type: 'agent_spawn',
      payload: {
        name: ORCHESTRATOR_NAME,
        isMain: true,
        task: `Session ${payload.session_id.slice(0, SESSION_ID_DISPLAY)}`,
      },
    }, payload.session_id)
  }

  private handlePreToolUse(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'
    const args = summarizeInput(toolName, payload.tool_input)

    // If this is the first event and no session start was received, auto-spawn
    if (!this.sessionState.has(payload.session_id)) {
      this.handleSessionStart(payload)
    }

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_start',
      payload: {
        agent: agentName,
        tool: toolName,
        args,
        preview: `${toolName}: ${args}`.slice(0, PREVIEW_MAX),
      },
    }, payload.session_id)
  }

  private handlePostToolUse(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'
    const result = payload.tool_response ? summarizeResult(payload.tool_response) : ''
    const tokenCost = estimateTokenCost(toolName, result)

    // Build discovery for file-related tools
    const discovery = buildDiscovery(toolName, extractFilePath(payload.tool_input), result)

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        result: result.slice(0, RESULT_MAX),
        tokenCost,
        ...(discovery ? { discovery } : {}),
      },
    }, payload.session_id)
  }

  private handlePostToolUseFailure(payload: HookPayload): void {
    const agentName = this.resolveAgentName(payload)
    const toolName = payload.tool_name || 'unknown'

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        result: `[FAILED] ${(payload.tool_response ? summarizeResult(payload.tool_response) : '').slice(0, FAILED_RESULT_MAX)}`,
        tokenCost: 0,
      },
    }, payload.session_id)
  }

  private handleSubagentStart(payload: HookPayload): void {
    // Track agent_id → name mapping for SubagentStop resolution, but do not
    // emit agent_spawn here.  The transcript parser independently spawns the
    // subagent using its description field (via resolveSubagentChildName),
    // which produces the user-facing name.  Emitting a second spawn from the
    // hook creates a duplicate node with a generic name like
    // "general-purpose-ab75a" alongside the correctly-named node.
    const agentType = payload.agent_type || 'subagent'
    const agentId = payload.agent_id || ''
    const sessionAgents = this.getOrCreateSession(payload.session_id).agentNames
    const childName = agentId ? `${agentType}-${agentId.slice(-SUBAGENT_ID_SUFFIX_LENGTH)}` : generateSubagentFallbackName(String(Date.now()), sessionAgents.size + 1)

    sessionAgents.set(agentId, childName)
  }

  private handleSubagentStop(payload: HookPayload): void {
    const agentId = payload.agent_id || ''
    const sessionAgents = this.sessionState.get(payload.session_id)?.agentNames
    const childName = sessionAgents?.get(agentId) || 'subagent'
    const parentName = this.resolveAgentName(payload)

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'subagent_return',
      payload: { child: childName, parent: parentName, summary: `${payload.agent_type} complete` },
    }, payload.session_id)

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: childName },
    }, payload.session_id)
  }

  /** Hold the PreToolUse response open while we ask the relay for a decision.
   *  Always ends `res` exactly once — either with the decision JSON or with
   *  an empty 200 (fall-through to Claude Code's default permission flow). */
  private requestPermissionDecision(
    payload: HookPayload,
    res: http.ServerResponse,
    itermSessionId?: string,
    termProgram?: string,
  ): void {
    const requestId = crypto.randomBytes(8).toString('hex')
    let settled = false

    const respond = (decision: PermissionDecision | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (decision) {
        const body = JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            ...decision,
          },
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(body)
      } else {
        res.writeHead(200)
        res.end()
      }
    }

    const timer = setTimeout(() => respond(null), PERMISSION_DECISION_TIMEOUT_MS)

    // If the listener (relay) is gone or throws, fall through silently.
    try {
      this._onDecisionRequest.fire({
        requestId,
        sessionId: payload.session_id,
        toolName: payload.tool_name || 'unknown',
        toolInput: payload.tool_input,
        cwd: payload.cwd,
        itermSessionId,
        termProgram,
        resolve: respond,
      })
    } catch (e) {
      log.error('decision request fire failed:', e)
      respond(null)
    }

    // If the request is aborted by Claude Code (it killed the hook because the
    // hook entry timeout fired), drop the pending state so the relay can't write
    // to a dead socket later.
    res.on('close', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
      }
    })
  }

  private handleNotification(payload: HookPayload): void {
    if (payload.notification_type !== 'permission_prompt') return

    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'permission_requested',
      payload: {
        agent: ORCHESTRATOR_NAME,
        message: payload.message || 'Permission needed',
        title: payload.title || 'Permission needed',
      },
    }, payload.session_id)
  }

  private handleStop(payload: HookPayload): void {
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: ORCHESTRATOR_NAME },
    }, payload.session_id)
  }

  private handleSessionEnd(payload: HookPayload): void {
    this.emit({
      time: this.elapsedSeconds(payload.session_id),
      type: 'agent_complete',
      payload: { name: ORCHESTRATOR_NAME, sessionEnd: true },
    }, payload.session_id)

    // Clean up per-session state to prevent unbounded Map growth
    this.sessionState.delete(payload.session_id)
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private resolveAgentName(payload: HookPayload): string {
    // If this event has an agent_id, look it up in the session's agent names.
    if (payload.agent_id) {
      const name = this.sessionState.get(payload.session_id)?.agentNames.get(payload.agent_id)
      if (name) return name
    }
    return ORCHESTRATOR_NAME
  }

  private emit(event: AgentEvent, sessionId?: string): void {
    this._onEvent.fire(sessionId ? { ...event, sessionId } : event)
  }

  dispose(): void {
    if (this.server) {
      this.server.close()
      this.server = null
    }
    this.sessionState.clear()
    this._onEvent.dispose()
    this._onDecisionRequest.dispose()
  }
}
