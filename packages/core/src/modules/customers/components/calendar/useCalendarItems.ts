"use client"

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { expandOccurrences } from '../../lib/calendar/recurrence'
import { getFetchWindow } from '../../lib/calendar/range'
import { mapInteractionToCalendarItem } from '../../lib/calendar/mapItem'
import {
  calendarInteractionPayloadSchema,
  type CalendarInteractionPayload,
  type CalendarItem,
  type CalendarRange,
} from './types'

const PAGE_LIMIT = 100
export const MAX_WINDOW_ITEMS = 500

type FetchInteractionWindowOptions = {
  recurrenceMasters?: boolean
}

/**
 * Cursor-follows `/api/customers/interactions` across the given window (already
 * padded by the caller) up to `MAX_WINDOW_ITEMS`. Shared by the grid data hook
 * and the editor's conflict probe so both see the exact same candidate set.
 */
export async function fetchInteractionWindow(
  window: CalendarRange,
  signal?: AbortSignal,
  options: FetchInteractionWindowOptions = {},
): Promise<{ payloads: CalendarInteractionPayload[]; truncated: boolean }> {
  const collected: CalendarInteractionPayload[] = []
  let cursor: string | undefined
  let truncated = false
  do {
    const params = new URLSearchParams({
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      limit: String(PAGE_LIMIT),
    })
    if (options.recurrenceMasters) params.set('recurrenceMasters', 'true')
    if (cursor) params.set('cursor', cursor)
    const call = await apiCall<{ items?: unknown[]; nextCursor?: string }>(
      `/api/customers/interactions?${params.toString()}`,
      { signal },
    )
    if (!call.ok) throw new Error(`[internal] calendar interactions fetch failed (${call.status})`)
    const pageItems = Array.isArray(call.result?.items) ? call.result.items : []
    for (const rawItem of pageItems) {
      const parsed = calendarInteractionPayloadSchema.safeParse(rawItem)
      if (parsed.success) collected.push(parsed.data)
    }
    cursor = typeof call.result?.nextCursor === 'string' ? call.result.nextCursor : undefined
    if (cursor && collected.length >= MAX_WINDOW_ITEMS) {
      truncated = true
      cursor = undefined
    }
  } while (cursor)
  return { payloads: collected.slice(0, MAX_WINDOW_ITEMS), truncated }
}

export function mergeInteractionPayloads(
  windowPayloads: CalendarInteractionPayload[],
  recurringPayloads: CalendarInteractionPayload[],
): { payloads: CalendarInteractionPayload[]; truncated: boolean } {
  const windowById = new Map(windowPayloads.map((payload) => [payload.id, payload]))
  const byId = new Map<string, CalendarInteractionPayload>()
  for (const payload of recurringPayloads) {
    byId.set(payload.id, windowById.get(payload.id) ?? payload)
  }
  for (const payload of windowPayloads) {
    if (!byId.has(payload.id)) byId.set(payload.id, payload)
  }
  const payloads = Array.from(byId.values())
  return {
    payloads: payloads.slice(0, MAX_WINDOW_ITEMS),
    truncated: payloads.length > MAX_WINDOW_ITEMS,
  }
}

export async function fetchCalendarCandidates(
  window: CalendarRange,
  signal?: AbortSignal,
): Promise<{ payloads: CalendarInteractionPayload[]; truncated: boolean }> {
  const [windowResult, recurringResult] = await Promise.all([
    fetchInteractionWindow(window, signal),
    fetchInteractionWindow(window, signal, { recurrenceMasters: true }),
  ])
  const merged = mergeInteractionPayloads(windowResult.payloads, recurringResult.payloads)
  return {
    payloads: merged.payloads,
    truncated: windowResult.truncated || recurringResult.truncated || merged.truncated,
  }
}

type ActivityTypeDictionaryEntry = {
  value?: unknown
  label?: unknown
  color?: unknown
  icon?: unknown
}

export type UseCalendarItemsResult = {
  items: CalendarItem[]
  isLoading: boolean
  error: string | null
  truncated: boolean
  typeLabels: Record<string, string>
  typeColors: Record<string, string | null>
  typeIcons: Record<string, string | null>
  refetch: () => void
}

<<<<<<< HEAD
export function useCalendarItems(range: CalendarRange): UseCalendarItemsResult {
  const [payloads, setPayloads] = React.useState<CalendarInteractionPayload[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [truncated, setTruncated] = React.useState(false)
  const [typeLabels, setTypeLabels] = React.useState<Record<string, string>>({})
  const [typeColors, setTypeColors] = React.useState<Record<string, string | null>>({})
  const [typeIcons, setTypeIcons] = React.useState<Record<string, string | null>>({})
=======
type ActivityTypes = Pick<UseCalendarItemsResult, 'typeLabels' | 'typeColors' | 'typeIcons'>
type InteractionWindow = Pick<UseCalendarItemsResult, 'isLoading' | 'error' | 'truncated'> & {
  payloads: CalendarInteractionPayload[]
}

const emptyActivityTypes: ActivityTypes = { typeLabels: {}, typeColors: {}, typeIcons: {} }
const loadingWindow: InteractionWindow = { payloads: [], isLoading: true, error: null, truncated: false }

export function useCalendarItems(
  range: CalendarRange,
  { maxItems = MAX_WINDOW_ITEMS }: UseCalendarItemsOptions = {},
): UseCalendarItemsResult {
  const scopeVersion = useOrganizationScopeVersion()
  const [activityTypes, setActivityTypes] = React.useState<(ActivityTypes & { scopeVersion: number }) | null>(null)
  const [interactionWindow, setInteractionWindow] = React.useState<(InteractionWindow & { scopeVersion: number }) | null>(null)
>>>>>>> 1b70c84298 (fix(customers): refresh calendar when switching organizations (#12759))
  const [reloadToken, setReloadToken] = React.useState(0)

  const { typeLabels, typeColors, typeIcons } = activityTypes?.scopeVersion === scopeVersion
    ? activityTypes
    : emptyActivityTypes
  const { payloads, isLoading, error, truncated } = interactionWindow?.scopeVersion === scopeVersion
    ? interactionWindow
    : loadingWindow

  const fromTime = range.from.getTime()
  const toTime = range.to.getTime()

  React.useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    async function loadActivityTypes() {
      const call = await apiCall<{ items?: ActivityTypeDictionaryEntry[] }>(
        '/api/customers/dictionaries/activity-types',
        { signal: controller.signal },
      )
      if (cancelled || !call.ok) return
      const entries = Array.isArray(call.result?.items) ? call.result.items : []
      const labels: Record<string, string> = {}
      const colors: Record<string, string | null> = {}
      const icons: Record<string, string | null> = {}
      for (const entry of entries) {
        if (typeof entry?.value !== 'string' || entry.value.length === 0) continue
        labels[entry.value] = typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : entry.value
        colors[entry.value] = typeof entry.color === 'string' && entry.color.length > 0 ? entry.color : null
        icons[entry.value] = typeof entry.icon === 'string' && entry.icon.length > 0 ? entry.icon : null
      }
      setActivityTypes({ scopeVersion, typeLabels: labels, typeColors: colors, typeIcons: icons })
    }
    loadActivityTypes().catch(() => {
      if (cancelled || controller.signal.aborted) return
      setActivityTypes({ scopeVersion, ...emptyActivityTypes })
    })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [scopeVersion])

  React.useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    async function loadInteractions() {
      setInteractionWindow((previous) => previous?.scopeVersion === scopeVersion
        ? { ...previous, isLoading: true, error: null }
        : { scopeVersion, ...loadingWindow })
      try {
        const fetchWindow = getFetchWindow({ from: new Date(fromTime), to: new Date(toTime) })
        const result = await fetchCalendarCandidates(fetchWindow, controller.signal)
        if (cancelled) return
        setInteractionWindow({ scopeVersion, ...result, isLoading: false, error: null })
      } catch (err) {
        if (cancelled || controller.signal.aborted) return
        setInteractionWindow({
          scopeVersion,
          ...loadingWindow,
          isLoading: false,
          error: err instanceof Error ? err.message : '[internal] calendar interactions fetch failed',
        })
      }
    }
    void loadInteractions()
    return () => {
      cancelled = true
      controller.abort()
    }
<<<<<<< HEAD
  }, [fromTime, toTime, reloadToken])
=======
  }, [scopeVersion, fromTime, toTime, itemLimit, reloadToken])
>>>>>>> 1b70c84298 (fix(customers): refresh calendar when switching organizations (#12759))

  const items = React.useMemo(() => {
    const expansionWindow = getFetchWindow({ from: new Date(fromTime), to: new Date(toTime) })
    const mapped: CalendarItem[] = []
    for (const payload of payloads) {
      const item = mapInteractionToCalendarItem(payload, typeColors)
      if (!item) continue
      mapped.push(...expandOccurrences(item, expansionWindow))
    }
    return mapped
  }, [payloads, typeColors, fromTime, toTime])

  const refetch = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  return { items, isLoading, error, truncated, typeLabels, typeColors, typeIcons, refetch }
}
