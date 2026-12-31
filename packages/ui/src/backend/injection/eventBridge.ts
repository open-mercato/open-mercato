"use client"
import { useEffect, useRef } from 'react'
import type { AppEventPayload } from '@open-mercato/shared/modules/widgets/injection'
import { subscribeOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from './useAppEvent'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { withBasePath } from '@open-mercato/shared/lib/url/basePath'

const logger = createLogger('ui').child({ component: 'EventBridge' })

const SSE_ENDPOINT = '/api/events/stream'
const HEARTBEAT_TIMEOUT = 45_000 // Expect heartbeat every 30s, allow 45s grace
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const DEDUP_WINDOW_MS = 500
const SCOPE_COOKIE_NAMES = [SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE] as const

function readScopeCookieSignature(): string {
  if (typeof document === 'undefined') return ''
  const values = new Map<string, string>()
  for (const part of document.cookie.split(';')) {
    const separatorIndex = part.indexOf('=')
    if (separatorIndex < 0) continue
    const name = part.slice(0, separatorIndex).trim()
    if ((SCOPE_COOKIE_NAMES as readonly string[]).includes(name)) {
      values.set(name, part.slice(separatorIndex + 1).trim())
    }
  }
  return SCOPE_COOKIE_NAMES.map((name) => `${name}=${values.get(name) ?? ''}`).join(';')
}

type EventBridgeReadyWindow = { __omEventBridgeReady?: boolean }

function setEventBridgeReady(ready: boolean): void {
  if (typeof window === 'undefined') return
  ;(window as unknown as EventBridgeReadyWindow).__omEventBridgeReady = ready
}

/**
 * React hook that establishes a singleton SSE connection to the event bridge.
 *
 * Mount once in the app shell/layout. Receives server-side events with
 * `clientBroadcast: true` and dispatches them as `om:event` CustomEvents
 * on the window object for consumption by `useAppEvent`.
 *
 * Features:
 * - Auto-reconnect with exponential backoff
 * - Deduplication within 500ms window
 * - Heartbeat-based liveness detection
 * - Singleton connection per browser tab
 */
export function useEventBridge(): void {
  const sourceRef = useRef<EventSource | null>(null)
  const reconnectAttempts = useRef(0)
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heartbeatTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recentEvents = useRef<Map<string, number>>(new Map())
  const hasEverConnected = useRef(false)
  const reconnectPending = useRef(false)
  const connectedScopeSignature = useRef<string | null>(null)

  useEffect(() => {
    let mounted = true

    function isPageVisible(): boolean {
      return document.visibilityState !== 'hidden'
    }

    function isDuplicate(eventPayload: AppEventPayload): boolean {
      const key = `${eventPayload.id}:${JSON.stringify(eventPayload.payload ?? {})}`
      const lastSeen = recentEvents.current.get(key)
      if (lastSeen && Date.now() - lastSeen < DEDUP_WINDOW_MS) return true
      recentEvents.current.set(key, Date.now())
      // Prune old entries
      if (recentEvents.current.size > 100) {
        const now = Date.now()
        for (const [k, v] of recentEvents.current) {
          if (now - v > DEDUP_WINDOW_MS * 2) recentEvents.current.delete(k)
        }
      }
      return false
    }

    function resetHeartbeatTimer() {
      if (heartbeatTimer.current) clearTimeout(heartbeatTimer.current)
      heartbeatTimer.current = setTimeout(() => {
        logger.warn('Heartbeat timeout — reconnecting')
        disconnect()
        scheduleReconnect()
      }, HEARTBEAT_TIMEOUT)
    }

    function connect() {
      if (!mounted || !isPageVisible()) return
      if (sourceRef.current) return

      try {
        const source = new EventSource(withBasePath(SSE_ENDPOINT), { withCredentials: true })
        sourceRef.current = source
        connectedScopeSignature.current = readScopeCookieSignature()

        source.onopen = () => {
          if (sourceRef.current !== source) return
          const shouldEmitReconnect = hasEverConnected.current && reconnectPending.current
          hasEverConnected.current = true
          reconnectPending.current = false
          reconnectAttempts.current = 0
          setEventBridgeReady(true)
          resetHeartbeatTimer()
          if (shouldEmitReconnect) {
            window.dispatchEvent(
              new CustomEvent(APP_EVENT_DOM_NAME, {
                detail: {
                  id: BRIDGE_RECONNECTED_EVENT_ID,
                  payload: {},
                  timestamp: Date.now(),
                  organizationId: '',
                } satisfies AppEventPayload,
              }),
            )
          }
        }

        source.onmessage = (event) => {
          if (sourceRef.current !== source) return
          resetHeartbeatTimer()
          if (!event.data || event.data === ':heartbeat') return

          try {
            const parsed = JSON.parse(event.data) as AppEventPayload
            if (!parsed.id || typeof parsed.id !== 'string') return

            if (isDuplicate(parsed)) return

            window.dispatchEvent(
              new CustomEvent(APP_EVENT_DOM_NAME, { detail: parsed }),
            )
          } catch {
            // Ignore malformed events
          }
        }

        source.onerror = () => {
          if (sourceRef.current !== source) return
          if (hasEverConnected.current) {
            reconnectPending.current = true
          }
          disconnect()
          if (mounted && isPageVisible()) scheduleReconnect()
        }
      } catch {
        if (hasEverConnected.current) {
          reconnectPending.current = true
        }
        if (mounted && isPageVisible()) scheduleReconnect()
      }
    }

    function disconnect() {
      setEventBridgeReady(false)
      if (sourceRef.current) {
        sourceRef.current.close()
        sourceRef.current = null
      }
      if (heartbeatTimer.current) {
        clearTimeout(heartbeatTimer.current)
        heartbeatTimer.current = null
      }
    }

    function scheduleReconnect() {
      if (reconnectTimer.current) return
      const delay = Math.min(
        RECONNECT_BASE_MS * Math.pow(2, reconnectAttempts.current),
        RECONNECT_MAX_MS,
      )
      reconnectAttempts.current++
      reconnectTimer.current = setTimeout(() => {
        reconnectTimer.current = null
        connect()
      }, delay)
    }

    function handleVisibilityChange() {
      if (!isPageVisible()) {
        if (hasEverConnected.current) reconnectPending.current = true
        disconnect()
        if (reconnectTimer.current) {
          clearTimeout(reconnectTimer.current)
          reconnectTimer.current = null
        }
        return
      }
      connect()
    }

    function handleOrganizationScopeChange() {
      if (sourceRef.current && connectedScopeSignature.current === readScopeCookieSignature()) return
      if (hasEverConnected.current) reconnectPending.current = true
      disconnect()
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current)
        reconnectTimer.current = null
      }
      reconnectAttempts.current = 0
      connect()
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    const unsubscribeOrganizationScope = subscribeOrganizationScopeChanged(handleOrganizationScopeChange)
    connect()

    return () => {
      mounted = false
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      unsubscribeOrganizationScope()
      disconnect()
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current)
        reconnectTimer.current = null
      }
    }
  }, [])
}
