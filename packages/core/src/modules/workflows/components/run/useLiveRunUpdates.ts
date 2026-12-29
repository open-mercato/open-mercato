'use client'

import * as React from 'react'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'

/**
 * A busy tenant can advance dozens of instances a second, and every step
 * advance re-emits `workflows.instance.started`. Collapsing the burst into one
 * refresh is what keeps a live run list from refetching per event.
 */
export const LIVE_REFRESH_THROTTLE_MS = 1500

export type UseLiveRunUpdatesOptions = {
  /**
   * When set, only events carrying this instance id refresh. Omit on the run
   * list, which cares about every instance in scope.
   */
  instanceId?: string | null
  onRefresh: () => void
  /** Turn the subscription off entirely (e.g. before the instance has loaded). */
  enabled?: boolean
  throttleMs?: number
  /**
   * Also refresh on `workflows.step.changed` — every step state transition and
   * every reported step progress change. Opt-in: the run detail needs it, a run
   * list does not and would otherwise refetch on every step of every run.
   */
  includeStepEvents?: boolean
}

/**
 * Live run updates (spec §8.3): "`workflows.instance.*` lifecycle events gain
 * `clientBroadcast: true`; run views subscribe via the DOM Event Bridge."
 *
 * The bridge is best-effort by design — the stream can drop, and the platform
 * caps an SSE payload at 4KB and replaces anything larger with a stub. So a
 * refresh is always a REFETCH, never an attempt to patch state from the
 * payload, and the hook also refreshes on the bridge's reconnect event to
 * close whatever gap the disconnection left.
 */
export function useLiveRunUpdates({
  instanceId,
  onRefresh,
  enabled = true,
  throttleMs = LIVE_REFRESH_THROTTLE_MS,
  includeStepEvents = false,
}: UseLiveRunUpdatesOptions): void {
  const onRefreshRef = React.useRef(onRefresh)
  onRefreshRef.current = onRefresh

  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRunRef = React.useRef(0)

  const scheduleRefresh = React.useCallback(() => {
    if (timerRef.current !== null) return
    const sinceLast = Date.now() - lastRunRef.current
    const delay = Math.max(throttleMs - sinceLast, 0)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      lastRunRef.current = Date.now()
      onRefreshRef.current()
    }, delay)
  }, [throttleMs])

  React.useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    },
    []
  )

  useAppEvent(
    'workflows.instance.*',
    (event) => {
      if (!enabled) return
      if (instanceId) {
        const payloadInstanceId = event.payload?.id
        if (typeof payloadInstanceId !== 'string' || payloadInstanceId !== instanceId) return
      }
      scheduleRefresh()
    },
    [enabled, instanceId, scheduleRefresh]
  )

  useAppEvent(
    'workflows.step.changed',
    (event) => {
      if (!enabled || !includeStepEvents) return
      if (instanceId) {
        const payloadInstanceId = event.payload?.instanceId
        if (typeof payloadInstanceId !== 'string' || payloadInstanceId !== instanceId) return
      }
      scheduleRefresh()
    },
    [enabled, includeStepEvents, instanceId, scheduleRefresh]
  )

  useAppEvent(
    BRIDGE_RECONNECTED_EVENT_ID,
    () => {
      if (!enabled) return
      scheduleRefresh()
    },
    [enabled, scheduleRefresh]
  )
}
