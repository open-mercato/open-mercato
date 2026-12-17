"use client"

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  createTileQueue,
  TILE_BUSY_RETRIES,
  TILE_REQUESTS_IN_FLIGHT,
  tileBusyRetryDelayMs,
  waitUnlessAborted,
  type TileQueue,
} from '../../../../lib/tile-queue'
import { browserTimeZone } from '../../../../lib/report-timezone'

export type TileStatus = 'ok' | 'too_heavy' | 'forbidden' | 'error'

export type TileResult = {
  tileId: string
  kind?: string
  status: TileStatus
  rows?: Record<string, unknown>[]
  total?: number
  meta?: unknown
  asOf?: string | null
  materialized?: boolean
  metric?: unknown
  gauge?: unknown
  recordList?: { columns: string[]; recordHref: string | null }
  filters?: { applied: string[]; ignored: string[] }
  error?: { code?: string; message?: string; estimateRows?: number | null }
}

export type TileState = { loading: boolean; result: TileResult | null; unsaved?: boolean }

export type DashboardRunInput = {
  params: Record<string, unknown>
  filters: Record<string, unknown>
  viewAsUserId: string | null
  /** Record-page embed the dashboard renders in; the server re-checks its bindings and visibility. */
  embedId?: string | null
}

const RERUN_DEBOUNCE_MS = 400

/** Oldest `asOf` among loaded tiles: the dashboard is "as of" its stalest tile. */
export function oldestAsOf(states: ReadonlyMap<string, TileState>): string | null {
  let oldest: string | null = null
  for (const state of states.values()) {
    const asOf = state.result?.asOf
    if (!asOf) continue
    if (!oldest || Date.parse(asOf) < Date.parse(oldest)) oldest = asOf
  }
  return oldest
}

/**
 * Progressive dashboard loading (spec 5 §1): one request per tile through
 * `POST /dashboards/:id/tiles/:tileId/run`, at most two in flight, visible
 * tiles first, `interactive` tier on first paint and `run` on Refresh.
 * Parameter / filter changes re-run every tile (debounced); auto-refresh
 * fires every `refreshIntervalMinutes` while the tab is visible.
 */
export function useDashboardTiles(input: {
  dashboardId: string | null
  tileIds: readonly string[]
  run: DashboardRunInput
  refreshIntervalMinutes: number | null
  onRunAs?: (runAs: { kind: string; userId: string } | null) => void
}) {
  const { dashboardId, refreshIntervalMinutes } = input
  const [states, setStates] = React.useState<Map<string, TileState>>(new Map())
  const [refreshToken, setRefreshToken] = React.useState(0)
  const runRef = React.useRef(input.run)
  runRef.current = input.run
  const onRunAsRef = React.useRef(input.onRunAs)
  onRunAsRef.current = input.onRunAs
  const tierRef = React.useRef<{ tier: 'interactive' | 'run'; refresh: boolean }>({ tier: 'interactive', refresh: false })
  const queueRef = React.useRef<TileQueue | null>(null)
  const generationRef = React.useRef(0)
  const observerRef = React.useRef<IntersectionObserver | null>(null)
  const nodesRef = React.useRef(new Map<Element, string>())
  const dashboardIdRef = React.useRef(dashboardId)
  dashboardIdRef.current = dashboardId
  const lastRefreshRef = React.useRef(0)

  const setTile = React.useCallback((tileId: string, next: TileState) => {
    setStates((prev) => {
      const copy = new Map(prev)
      copy.set(tileId, next)
      return copy
    })
  }, [])

  if (!queueRef.current) {
    queueRef.current = createTileQueue({
      limit: TILE_REQUESTS_IN_FLIGHT,
      run: async (tileId, signal, generation) => {
        const dashboardId = dashboardIdRef.current
        if (!dashboardId) return
        setStates((prev) => {
          const copy = new Map(prev)
          copy.set(tileId, { loading: true, result: prev.get(tileId)?.result ?? null })
          return copy
        })
        const { tier, refresh } = tierRef.current
        const body = {
          params: runRef.current.params,
          filters: runRef.current.filters,
          ...(runRef.current.viewAsUserId ? { viewAsUserId: runRef.current.viewAsUserId } : {}),
          ...(runRef.current.embedId ? { embedId: runRef.current.embedId } : {}),
          tier,
          ...(refresh ? { refresh: true } : {}),
          timeZone: browserTimeZone(),
        }
        const send = () =>
          apiCall<TileResult & { runAs?: { kind: string; userId: string }; error?: { code?: string; message?: string } }>(
            `/api/reports/dashboards/${encodeURIComponent(dashboardId)}/tiles/${encodeURIComponent(tileId)}/run`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal },
          ).catch(() => null)
        let call = await send()
        // Busy server: back off (Retry-After) and retry instead of rendering an error.
        for (let attempt = 0; call?.status === 429 && attempt < TILE_BUSY_RETRIES; attempt += 1) {
          const delay = tileBusyRetryDelayMs(call.response?.headers?.get('Retry-After'), attempt)
          if (!(await waitUnlessAborted(delay, signal))) return
          call = await send()
        }
        if (signal.aborted || generation !== generationRef.current) return
        if (!call) {
          setTile(tileId, { loading: false, result: { tileId, status: 'error', error: { code: 'network' } } })
          return
        }
        const result = call.result
        if (!call.ok) {
          const code = result?.error?.code
          setTile(tileId, {
            loading: false,
            unsaved: code === 'DASHBOARD_TILE_NOT_FOUND',
            result: { tileId, status: call.status === 403 ? 'forbidden' : 'error', error: { code, message: result?.error?.message } },
          })
          return
        }
        if (result?.runAs) onRunAsRef.current?.(result.runAs)
        setTile(tileId, { loading: false, result: result ?? null })
      },
    })
  }

  const tileKey = input.tileIds.join('|')
  const runKey = JSON.stringify(input.run)
  const firstRun = React.useRef(true)

  React.useEffect(() => {
    if (!dashboardId) return
    const queue = queueRef.current!
    const refreshed = refreshToken !== lastRefreshRef.current
    const immediate = firstRun.current || refreshed
    const handle = window.setTimeout(() => {
      firstRun.current = false
      if (!refreshed) tierRef.current = { tier: 'interactive', refresh: false }
      lastRefreshRef.current = refreshToken
      generationRef.current = queue.reset(tileKey ? tileKey.split('|') : [])
    }, immediate ? 0 : RERUN_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [dashboardId, tileKey, runKey, refreshToken])

  React.useEffect(() => () => queueRef.current?.dispose(), [])

  const refresh = React.useCallback(() => {
    tierRef.current = { tier: 'run', refresh: true }
    setRefreshToken((value) => value + 1)
  }, [])

  const retry = React.useCallback((tileId: string) => {
    queueRef.current?.retry(tileId)
  }, [])

  React.useEffect(() => {
    if (!refreshIntervalMinutes || refreshIntervalMinutes < 5) return
    const handle = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      refresh()
    }, refreshIntervalMinutes * 60_000)
    return () => window.clearInterval(handle)
  }, [refresh, refreshIntervalMinutes])

  const registerTile = React.useCallback((tileId: string) => (node: HTMLElement | null) => {
    if (typeof IntersectionObserver === 'undefined') return
    if (!observerRef.current) {
      observerRef.current = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const id = nodesRef.current.get(entry.target)
          if (id) queueRef.current?.setVisible(id, entry.isIntersecting)
        }
      })
    }
    for (const [element, id] of nodesRef.current) {
      if (id === tileId && element !== node) {
        observerRef.current.unobserve(element)
        nodesRef.current.delete(element)
      }
    }
    if (node && !nodesRef.current.has(node)) {
      nodesRef.current.set(node, tileId)
      observerRef.current.observe(node)
    }
  }, [])

  React.useEffect(() => () => observerRef.current?.disconnect(), [])

  const anyLoading = Array.from(states.values()).some((state) => state.loading)
  return { states, refresh, retry, registerTile, anyLoading, asOf: oldestAsOf(states) }
}
