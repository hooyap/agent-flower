'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { vscodeBridge, type ConnectionStatus, type AgentEvent, type SessionInfo } from '@/lib/vscode-bridge'
import { SimulationEvent } from '@/lib/agent-types'

interface BridgeHookResult {
  isVSCode: boolean
  connectionStatus: ConnectionStatus
  /** Events received from VS Code extension, converted to SimulationEvent format */
  pendingEvents: readonly SimulationEvent[]
  /** Call after consuming events to clear the queue */
  consumeEvents: () => void
  /** Whether to show mock data (standalone mode or explicit config) */
  useMockData: boolean
  /** Whether CLAUDE_CODE_DISABLE_1M_CONTEXT=1 is set — caps context window to 200k */
  disable1MContext: boolean
  /** Open a file in the VS Code editor */
  bridgeOpenFile: (filePath: string, line?: number) => void
  /** Known sessions from the extension */
  sessions: SessionInfo[]
  /** Currently selected session ID */
  selectedSessionId: string | null
  /** Select a session to view (does not fetch events — call fetchSessionEvents after state swap). */
  selectSession: (sessionId: string | null) => void
  /** Fetch events for a session from the relay (seq > afterSeq) and push them
   *  into pending. Resolves once events are queued; the animation frame will
   *  drain them on the next tick. */
  fetchSessionEvents: (sessionId: string, afterSeq?: number) => Promise<void>
  /** Highest seq applied for a session — opaque token for save/restore. */
  getSessionSeq: (sessionId: string) => number
  /** Ref to the currently selected session ID — updated synchronously, not via React state */
  selectedSessionIdRef: React.RefObject<string | null>
  /** Session IDs that have received events while not selected */
  sessionsWithActivity: Set<string>
  /** Remove a session from the list */
  removeSession: (sessionId: string) => void
}

/**
 * Connects the VS Code bridge to the React app.
 * When running standalone, returns useMockData=true and no events.
 * When inside VS Code, receives events and forwards control commands.
 *
 * Supports multi-session: events are buffered per-session so switching
 * sessions replays the correct event history.
 */
export function useVSCodeBridge(): BridgeHookResult {
  const [isVSCode, setIsVSCode] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [useMockData, setUseMockData] = useState(
    process.env.NEXT_PUBLIC_DEMO !== '0'
  )
  const [disable1MContext, setDisable1MContext] = useState(false)
  const pendingEventsRef = useRef<SimulationEvent[]>([])
  const [, setEventVersion] = useState(0) // trigger re-render on new events

  // Session state
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const selectedSessionIdRef = useRef<string | null>(null)
  /** Highest seq seen per session — opaque watermark. Updated by both live SSE
   *  events and fetchSessionEvents responses. Bounded by session count, not
   *  event count, so it does NOT leak the way the old sessionEventsRef did. */
  const lastSeqRef = useRef<Map<string, number>>(new Map())
  /** While a switch is pending, live events for the target session pile up here
   *  instead of going into pendingEventsRef directly, so a fetch in flight
   *  can complete and have its result applied BEFORE the live tail. After the
   *  fetch returns, buffered events with seq > fetch.lastSeq get appended.
   *  Each entry carries the original seq so dedup is exact. */
  const switchBufferRef = useRef<{ sessionId: string | null; events: Array<{ event: SimulationEvent; seq: number | undefined }> }>({ sessionId: null, events: [] })
  /** True while a session switch is pending (between auto-select and useLayoutEffect).
   *  Prevents the animation frame from processing events in the wrong simulation context. */
  const sessionSwitchPendingRef = useRef(false)
  const [sessionsWithActivity, setSessionsWithActivity] = useState<Set<string>>(new Set())

  // Connect to standalone dev relay server via SSE when not in VS Code
  useEffect(() => {
    if (typeof window === 'undefined') return
    const bridge = vscodeBridge
    if (!bridge) return

    // Skip in VS Code — extension handles events via postMessage
    if (bridge.isVSCode) return

    // Connect to relay in dev mode or standalone CLI mode
    const isStandalone = process.env.AGENT_FLOW_STANDALONE === '1'
    if (!isStandalone && (process.env.NODE_ENV !== 'development' || process.env.NEXT_PUBLIC_DEMO !== '0')) return

    const relayPort = process.env.NEXT_PUBLIC_RELAY_PORT || ''
    const es = new EventSource(relayPort ? `http://127.0.0.1:${relayPort}/events` : '/events')

    es.onopen = () => {
      setConnectionStatus('connected')
      setUseMockData(false)
    }
    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data)
        window.postMessage(data, '*')
      } catch {}
    }
    es.onerror = () => {
      setConnectionStatus('disconnected')
    }

    return () => {
      es.close()
    }
  }, [])

  useEffect(() => {
    const bridge = vscodeBridge
    if (!bridge) { return }

    // Listen for bridge initialization (event-driven, no polling)
    const unsubInit = bridge.onInit(() => {
      setIsVSCode(true)
      setUseMockData(false)
    })

    // Live event handler. Relay is the source-of-truth for history; web only
    // applies what's relevant to the currently-visible simulation. Buffer for
    // session-switch races; dedup by seq when out-of-order or replayed.
    const unsubEvent = bridge.onEvent((event: AgentEvent) => {
      const simEvent: SimulationEvent = {
        time: event.time,
        type: event.type as SimulationEvent['type'],
        payload: event.payload,
        sessionId: event.sessionId,
      }

      // Dedup + watermark update. Relay stamps seq monotonically per session;
      // an event with seq <= our high-water mark has already been applied
      // (either by an earlier live delivery or by fetchSessionEvents).
      if (event.sessionId && typeof event.seq === 'number') {
        const lastSeq = lastSeqRef.current.get(event.sessionId) || 0
        if (event.seq <= lastSeq) return
        lastSeqRef.current.set(event.sessionId, event.seq)
      }

      const selected = selectedSessionIdRef.current

      // If we're switching INTO this session right now, stash the event in
      // the switch buffer so fetchSessionEvents can interleave it correctly.
      if (sessionSwitchPendingRef.current && event.sessionId
          && switchBufferRef.current.sessionId === event.sessionId) {
        switchBufferRef.current.events.push({ event: simEvent, seq: event.seq })
      } else if (selected && event.sessionId === selected && !sessionSwitchPendingRef.current) {
        pendingEventsRef.current.push(simEvent)
        setEventVersion(v => v + 1)
      } else if (event.sessionId && event.sessionId !== selected) {
        // Track background activity for unselected sessions
        setSessionsWithActivity(prev => {
          if (prev.has(event.sessionId!)) return prev
          const next = new Set(prev)
          next.add(event.sessionId!)
          return next
        })
      }

      // Re-add dismissed sessions when new events arrive
      if (event.sessionId && dismissedSessionsRef.current.has(event.sessionId)) {
        const saved = dismissedSessionsRef.current.get(event.sessionId)
        dismissedSessionsRef.current.delete(event.sessionId)
        if (saved) {
          setSessions(prev => {
            if (prev.find(s => s.id === saved.id)) return prev
            return [...prev, { ...saved, status: 'active' as const, lastActivityTime: Date.now() }]
          })
        }
      }
    })

    const unsubStatus = bridge.onStatus((status) => {
      setConnectionStatus(status)
    })

    const unsubConfig = bridge.onConfig((config) => {
      if (config.showMockData !== undefined) { setUseMockData(config.showMockData) }
      if (config.disable1MContext !== undefined) { setDisable1MContext(config.disable1MContext) }
    })

    // Session lifecycle tracking
    // Note: these handlers only update session list + selection state.
    // Event flushing is handled by the consumer (index.tsx effect) to avoid
    // races between auto-flush here and save/restore logic there.
    const unsubSession = bridge.onSession((type, data) => {
      if (type === 'reset') {
        // Panel was reopened — clear all stale state
        setSessions([])
        setSelectedSessionId(null)
        selectedSessionIdRef.current = null
        pendingEventsRef.current.length = 0
        lastSeqRef.current.clear()
        switchBufferRef.current = { sessionId: null, events: [] }
        setSessionsWithActivity(new Set())
        dismissedSessionsRef.current.clear()
        setEventVersion(v => v + 1)
        return
      }
      if (type === 'list') {
        const sessionList = data as SessionInfo[]
        setSessions(sessionList)
        // Auto-select: prefer active sessions, then most recently active.
        // Only set selection — useLayoutEffect handles flushing events.
        if (!selectedSessionIdRef.current && sessionList.length > 0) {
          const sorted = [...sessionList].sort((a, b) => {
            const aActive = a.status === 'active' ? 1 : 0
            const bActive = b.status === 'active' ? 1 : 0
            if (aActive !== bActive) return bActive - aActive
            return b.lastActivityTime - a.lastActivityTime
          })
          const autoId = sorted[0].id
          sessionSwitchPendingRef.current = true
          pendingEventsRef.current.length = 0
          selectedSessionIdRef.current = autoId
          setSelectedSessionId(autoId)
        }
      } else if (type === 'started') {
        const session = data as SessionInfo
        setSessions(prev => {
          const existing = prev.find(s => s.id === session.id)
          if (existing) {
            // Session resumed after inactivity — mark active again
            return prev.map(s => s.id === session.id
              ? { ...s, status: 'active' as const, lastActivityTime: Date.now() }
              : s)
          }
          return [...prev, session]
        })
        // Auto-select ONLY when nothing is selected yet (cold-start convenience).
        // Otherwise leave selection alone — users may have this tab pinned to
        // a specific session while monitoring others in separate browser tabs.
        // New sessions still appear in the tab list and flash sessionsWithActivity
        // so they're not invisible; they just don't yank focus.
        if (!selectedSessionIdRef.current) {
          sessionSwitchPendingRef.current = true
          pendingEventsRef.current.length = 0
          selectedSessionIdRef.current = session.id
          setSelectedSessionId(session.id)
        } else if (session.id !== selectedSessionIdRef.current) {
          setSessionsWithActivity(prev => {
            if (prev.has(session.id)) return prev
            const next = new Set(prev)
            next.add(session.id)
            return next
          })
        }
      } else if (type === 'updated') {
        const { sessionId, label } = data as { sessionId: string; label: string }
        setSessions(prev => prev.map(s =>
          s.id === sessionId ? { ...s, label } : s
        ))
      } else if (type === 'ended') {
        const sessionId = data as string
        setSessions(prev => prev.map(s =>
          s.id === sessionId ? { ...s, status: 'completed' as const } : s
        ))
      }
    })

    return () => {
      unsubInit()
      unsubEvent()
      unsubStatus()
      unsubConfig()
      unsubSession()
    }
  }, [])

  const consumeEvents = useCallback(() => {
    // Clear in-place so stale closures in animation callbacks
    // also see the cleared array (prevents multi-frame reprocessing)
    pendingEventsRef.current.length = 0
  }, [])

  /** Switch session selection. Does NOT flush events — call flushSessionEvents
   *  from useLayoutEffect after the simulation state has been saved/swapped. */
  const selectSession = useCallback((sessionId: string | null) => {
    // Block event delivery to pending until the simulation state is swapped
    sessionSwitchPendingRef.current = true
    pendingEventsRef.current.length = 0
    selectedSessionIdRef.current = sessionId
    setSelectedSessionId(sessionId)
    if (sessionId) {
      setSessionsWithActivity(prev => {
        if (!prev.has(sessionId)) return prev
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }, [])

  /** Fetch this session's events (seq > afterSeq) from the relay and push
   *  them into pending. Handles three things at once:
   *    1. Drains any live events that arrived during the switch (switchBuffer)
   *    2. Dedups against what the fetch already returned (by seq)
   *    3. Clears sessionSwitchPendingRef so live events resume going to pending
   *
   *  Race-free with concurrent live arrivals: events that arrive AFTER fetch
   *  returns but BEFORE we clear switchPending also land in switchBuffer and
   *  get drained synchronously here. Events arriving after switchPending=false
   *  flow through the normal live path and are deduped by seq watermark. */
  const fetchSessionEvents = useCallback(async (sessionId: string, afterSeq = 0): Promise<void> => {
    // Subscribe live arrivals for this session into the switch buffer.
    switchBufferRef.current = { sessionId, events: [] }
    sessionSwitchPendingRef.current = true

    const port = process.env.NEXT_PUBLIC_RELAY_PORT || ''
    const base = port ? `http://127.0.0.1:${port}` : ''
    let result: { events: AgentEvent[]; lastSeq: number; oldestSeq: number; known: boolean } = {
      events: [], lastSeq: 0, oldestSeq: 0, known: false,
    }
    try {
      const r = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/events?after=${afterSeq}`)
      if (r.ok) result = await r.json()
    } catch {
      // Relay unreachable — clear switch state and bail. The animation frame
      // sees an empty pending; user will get live events but no history.
    }

    // Race-free drain: append fetched, then any switchBuffer events with
    // seq > fetch.lastSeq (i.e. arrived after the relay snapshotted).
    // The switch buffer is keyed by sessionId so events from OTHER sessions
    // that arrived in parallel don't get dragged into pending.
    const fetched = result.events.map(e => ({
      time: e.time,
      type: e.type as SimulationEvent['type'],
      payload: e.payload,
      sessionId: e.sessionId,
    }))
    const liveTail = switchBufferRef.current.events
      .filter(({ seq }) => seq === undefined || seq > result.lastSeq)
      .map(({ event }) => event)
    pendingEventsRef.current.push(...fetched, ...liveTail)
    switchBufferRef.current = { sessionId: null, events: [] }
    sessionSwitchPendingRef.current = false

    // Update high-water mark — already updated incrementally by live handler,
    // but the fetch result may extend beyond what we saw live (events that
    // were broadcast before our SSE subscription caught up).
    const prevSeq = lastSeqRef.current.get(sessionId) || 0
    lastSeqRef.current.set(sessionId, Math.max(prevSeq, result.lastSeq))

    setEventVersion(v => v + 1)
  }, [])

  const getSessionSeq = useCallback((sessionId: string): number => {
    return lastSeqRef.current.get(sessionId) ?? 0
  }, [])

  const dismissedSessionsRef = useRef<Map<string, SessionInfo>>(new Map())

  const removeSession = useCallback((sessionId: string) => {
    setSessions(prev => {
      const session = prev.find(s => s.id === sessionId)
      if (session) { dismissedSessionsRef.current.set(sessionId, session) }
      return prev.filter(s => s.id !== sessionId)
    })
    setSessionsWithActivity(prev => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
  }, [])

  const bridgeOpenFile = useCallback((filePath: string, line?: number) => {
    vscodeBridge?.openFile(filePath, line)
  }, [])

  return {
    isVSCode,
    connectionStatus,
    pendingEvents: pendingEventsRef.current,
    consumeEvents,
    useMockData,
    disable1MContext,
    bridgeOpenFile,
    sessions,
    selectedSessionId,
    selectedSessionIdRef,
    selectSession,
    fetchSessionEvents,
    getSessionSeq,
    sessionsWithActivity,
    removeSession,
  }
}
