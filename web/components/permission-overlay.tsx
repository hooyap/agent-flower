'use client'

import { useEffect, useState, useCallback, useRef } from 'react'

interface PermissionRequest {
  requestId: string
  sessionId: string
  toolName: string
  toolInput?: Record<string, unknown>
  cwd?: string
  /** Hook process inherits this from Claude Code's shell env. When present,
   *  the iterm-focus helper jumps straight to that pane. */
  itermSessionId?: string
  termProgram?: string
  time: number
}

type Decision = { permissionDecision: 'allow' | 'deny' | 'ask'; permissionDecisionReason?: string }

function relayBase(): string {
  const port = process.env.NEXT_PUBLIC_RELAY_PORT || ''
  return port ? `http://127.0.0.1:${port}` : ''
}

function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return ''
  const keys = ['command', 'file_path', 'path', 'url', 'pattern', 'query']
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v) return `${k}: ${v}`
  }
  try { return JSON.stringify(input) } catch { return '' }
}

interface Props {
  /** Currently visible session in the visualizer. Requests for other sessions
   *  remain queued in state but are not rendered — switching tabs reveals them.
   *  null disables rendering entirely (no session selected). */
  currentSessionId: string | null
}

/** Below this many characters, args render fully. Above it, the preview is
 *  truncated and an "expand" toggle is shown. Keep small so a long Bash
 *  command or file content doesn't push the card off the canvas. */
const ARGS_PREVIEW_MAX = 180

export function PermissionOverlay({ currentSessionId }: Props) {
  const [queue, setQueue] = useState<PermissionRequest[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  /** Request IDs whose hook has timed out server-side. Buttons swap to a
   *  single "open terminal" since allow/deny would 404 — the parked hook
   *  is already closed and Claude is using its default permission UI. */
  const [expired, setExpired] = useState<Set<string>>(new Set())
  // Mirror state for synchronous reads from the message handler — avoids
  // running side-effects inside setQueue's updater function, which React
  // warns about because the updater runs during render/commit.
  const queueRef = useRef<PermissionRequest[]>([])
  queueRef.current = queue

  /** Fire-and-forget POST to release a parked hook with the given decision.
   *  `null` = fall-through (Claude Code uses its default permission UI).
   *  Also dispatches a local custom event so the canvas tint listener can
   *  clear immediately, in lockstep with the queue change. */
  const sendDecision = useCallback((requestId: string, sessionId: string, decision: Decision | null) => {
    window.dispatchEvent(new CustomEvent('agent-flow:permission-resolved', { detail: { requestId, sessionId } }))
    fetch(`${relayBase()}/permission-response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, decision }),
    }).catch(() => { /* relay gone — hook will time out anyway */ })
  }, [])

  useEffect(() => {
    const handler = (e: MessageEvent) => {
      const data = e.data
      if (!data || typeof data.type !== 'string') return

      if (data.type === 'permission-request') {
        const req = data.request as PermissionRequest
        if (!req?.requestId) return

        // Compute everything outside setQueue's updater so side effects (event
        // dispatch + sendDecision fetch) don't run during React's render phase.
        const current = queueRef.current
        if (current.find(p => p.requestId === req.requestId)) return
        // Per-session overwrite: at any moment Claude has at most one PreToolUse
        // hook in-flight per session. Release stale ones so the relay drops
        // their parked response immediately instead of timing out.
        const stale = current.filter(p => p.sessionId === req.sessionId)
        const next = [...current.filter(p => p.sessionId !== req.sessionId), req]

        setQueue(next)
        window.dispatchEvent(new CustomEvent('agent-flow:permission-pending', { detail: { sessionId: req.sessionId } }))
        for (const s of stale) sendDecision(s.requestId, s.sessionId, null)
        return
      }

      if (data.type === 'permission-expired') {
        // Server timed the hook out; swap buttons to "open terminal" since
        // Claude is now showing its own permission UI in the user's iTerm.
        const requestId = data.requestId
        if (!requestId) return
        setExpired(prev => {
          if (prev.has(requestId)) return prev
          const next = new Set(prev); next.add(requestId); return next
        })
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [sendDecision])

  const respond = useCallback((requestId: string, sessionId: string, decision: Decision | null) => {
    setQueue(prev => prev.filter(p => p.requestId !== requestId))
    setExpired(prev => {
      if (!prev.has(requestId)) return prev
      const next = new Set(prev); next.delete(requestId); return next
    })
    sendDecision(requestId, sessionId, decision)
  }, [sendDecision])

  /** Fire-and-forget POST that asks the relay's iTerm helper to bring the
   *  terminal running this session's Claude to the foreground. Used by:
   *    - "ask" click: user wants to answer Claude's native prompt
   *    - "open terminal" on an expired entry: hook is dead, user must answer
   *      in iTerm regardless
   *  Prefers itermSessionId (O(1) lookup) and falls back to cwd. */
  const focusTerminal = useCallback((req: { cwd?: string; itermSessionId?: string; sessionId: string }) => {
    if (!req.itermSessionId && !req.cwd) return
    fetch(`${relayBase()}/focus-terminal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cwd: req.cwd,
        sessionId: req.sessionId,
        itermSessionId: req.itermSessionId,
      }),
    }).catch(() => { /* iTerm not running / not on macOS — silent */ })
  }, [])

  const dismissExpired = useCallback((req: PermissionRequest) => {
    setQueue(prev => prev.filter(p => p.requestId !== req.requestId))
    setExpired(prev => {
      if (!prev.has(req.requestId)) return prev
      const next = new Set(prev); next.delete(req.requestId); return next
    })
    window.dispatchEvent(new CustomEvent('agent-flow:permission-resolved', { detail: { requestId: req.requestId, sessionId: req.sessionId } }))
    focusTerminal(req)
  }, [focusTerminal])

  if (!currentSessionId) return null
  const visible = queue.filter(r => r.sessionId === currentSessionId)
  if (!visible.length) return null

  const current = visible[0]
  const args = summarizeInput(current.toolInput)
  const remaining = visible.length - 1
  const overflows = args.length > ARGS_PREVIEW_MAX
  const isExpanded = !!expanded[current.requestId]
  const displayArgs = overflows && !isExpanded ? args.slice(0, ARGS_PREVIEW_MAX) + '…' : args
  const isExpired = expired.has(current.requestId)

  return (
    <div
      className="absolute bottom-4 right-4 z-30 w-[360px] rounded-md border border-cyan-500/40 bg-[#0a0a1a]/95 backdrop-blur-md shadow-lg shadow-cyan-500/10"
      style={{ fontFamily: "'SF Mono', 'Fira Code', monospace" }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="px-3 pt-2 pb-1 flex items-center justify-between border-b border-cyan-500/20">
        <div className={`text-[10px] uppercase tracking-widest ${isExpired ? 'text-red-400/80' : 'text-cyan-400/80'}`}>
          {isExpired ? 'Permission — answer in iTerm' : 'Permission'}
        </div>
        {remaining > 0 && (
          <div className="text-[10px] text-cyan-400/70">+{remaining} queued</div>
        )}
      </div>

      <div className="px-3 py-2">
        <div className="text-xs text-cyan-300">{current.toolName}</div>
        {args && (
          <div
            className={`text-[11px] text-gray-400 mt-1 break-all whitespace-pre-wrap ${isExpanded ? 'max-h-48 overflow-y-auto' : ''}`}
          >
            {displayArgs}
            {overflows && (
              <button
                className="ml-1 text-cyan-400/80 hover:text-cyan-300"
                onClick={() => setExpanded(prev => ({ ...prev, [current.requestId]: !prev[current.requestId] }))}
              >
                {isExpanded ? '▴ collapse' : '▾ expand'}
              </button>
            )}
          </div>
        )}
        {current.cwd && (
          <div className="text-[10px] text-gray-500 mt-1.5 truncate">cwd: {current.cwd}</div>
        )}
      </div>

      <div className="px-3 pb-3 flex gap-1.5 justify-end">
        {isExpired ? (
          <button
            className="px-2.5 py-1 rounded text-[11px] bg-red-500/90 text-white hover:bg-red-500 font-medium"
            onClick={() => dismissExpired(current)}
            title="Bring iTerm to the foreground and focus the session running this Claude"
          >
            open terminal
          </button>
        ) : (
          <>
            <button
              className="px-2.5 py-1 rounded text-[11px] text-gray-400 hover:bg-gray-800/60 border border-transparent"
              onClick={() => {
                respond(current.requestId, current.sessionId, null)
                focusTerminal(current)
              }}
              title="Let Claude Code use its default permission UI (and focus iTerm)"
            >
              ask
            </button>
            <button
              className="px-2.5 py-1 rounded text-[11px] text-red-300 hover:bg-red-500/10 border border-red-500/40"
              onClick={() => respond(current.requestId, current.sessionId, { permissionDecision: 'deny', permissionDecisionReason: 'denied via Agent Flow' })}
            >
              deny
            </button>
            <button
              className="px-2.5 py-1 rounded text-[11px] bg-cyan-500 text-black hover:bg-cyan-400 font-medium"
              onClick={() => respond(current.requestId, current.sessionId, { permissionDecision: 'allow', permissionDecisionReason: 'allowed via Agent Flow' })}
            >
              allow
            </button>
          </>
        )}
      </div>
    </div>
  )
}
