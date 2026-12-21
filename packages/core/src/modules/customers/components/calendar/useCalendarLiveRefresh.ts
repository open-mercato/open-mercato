"use client"

import * as React from 'react'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'

export const CALENDAR_CHANGED_EVENT = 'customers.calendar.changed'
export const CALENDAR_LIVE_REFRESH_INTERVAL_MS = 1500

/**
 * Throttled refetch driven by the `customers.calendar.changed` DOM bridge signal:
 * the first signal refreshes immediately, later signals inside the interval
 * collapse into one trailing refresh so a burst never leaves the view stale.
 */
export function useCalendarLiveRefresh(refetch: () => void, intervalMs: number = CALENDAR_LIVE_REFRESH_INTERVAL_MS): void {
  const refetchRef = React.useRef(refetch)
  refetchRef.current = refetch
  const lastRunRef = React.useRef(0)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const schedule = React.useCallback(() => {
    const elapsed = Date.now() - lastRunRef.current
    if (elapsed >= intervalMs && !timerRef.current) {
      lastRunRef.current = Date.now()
      refetchRef.current()
      return
    }
    if (timerRef.current) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      lastRunRef.current = Date.now()
      refetchRef.current()
    }, Math.max(0, intervalMs - elapsed))
  }, [intervalMs])

  useAppEvent(CALENDAR_CHANGED_EVENT, schedule, [schedule])
}
