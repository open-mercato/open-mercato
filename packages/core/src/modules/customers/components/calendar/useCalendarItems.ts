"use client"

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'
import { expandOccurrences } from '../../lib/calendar/recurrence'
import { getFetchWindow } from '../../lib/calendar/range'
import { mapInteractionToCalendarItem } from '../../lib/calendar/mapItem'
import { fetchExternalCalendarItems, type CalendarItemSource } from '../../lib/calendar/externalItems'
import { fetchCalendarCandidates, MAX_WINDOW_ITEMS } from '@open-mercato/core/helpers/calendar/interactionCandidates'
import { calendarDayStartInstant } from '@open-mercato/core/helpers/calendar/timezone'
import type { CalendarInteractionPayload, CalendarItem, CalendarRange } from './types'

export {
  fetchCalendarCandidates,
  fetchInteractionWindow,
  MAX_WINDOW_ITEMS,
  mergeInteractionPayloads,
} from '@open-mercato/core/helpers/calendar/interactionCandidates'

type ActivityTypeDictionaryEntry = {
  value?: unknown
  label?: unknown
  color?: unknown
  icon?: unknown
}

export type UseCalendarItemsOptions = {
  maxItems?: number
  externalSources?: readonly CalendarItemSource[]
}

export type UseCalendarItemsResult = {
  items: CalendarItem[]
  isLoading: boolean
  error: string | null
  truncated: boolean
  externalSourceFailures: Array<{ id: string; labelKey: string }>
  typeLabels: Record<string, string>
  typeColors: Record<string, string | null>
  typeIcons: Record<string, string | null>
  refetch: () => void
}

const EMPTY_EXTERNAL_SOURCES: readonly CalendarItemSource[] = []

function projectDateOnlyExternalItem(item: CalendarItem, timeZone: string): CalendarItem {
  if (!item.allDay) return item
  const startIso = item.start.toISOString()
  const endIso = item.end.toISOString()
  if (!startIso.endsWith('T00:00:00.000Z') || !endIso.endsWith('T00:00:00.000Z')) return item

  const start = calendarDayStartInstant(startIso.slice(0, 10), timeZone)
  const end = calendarDayStartInstant(endIso.slice(0, 10), timeZone)
  return start && end && end > start ? { ...item, start, end } : item
}

export function useCalendarItems(
  range: CalendarRange,
  { maxItems = MAX_WINDOW_ITEMS, externalSources = EMPTY_EXTERNAL_SOURCES }: UseCalendarItemsOptions = {},
): UseCalendarItemsResult {
  const timeZone = useDisplayTimeZone()
  const scopeVersion = useOrganizationScopeVersion()
  const [payloads, setPayloads] = React.useState<CalendarInteractionPayload[]>([])
  const [externalLoading, setExternalLoading] = React.useState(false)
  const [externalItems, setExternalItems] = React.useState<CalendarItem[]>([])
  const [externalTruncated, setExternalTruncated] = React.useState(false)
  const [externalSourceFailures, setExternalSourceFailures] = React.useState<Array<{ id: string; labelKey: string }>>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [truncated, setTruncated] = React.useState(false)
  const [typeLabels, setTypeLabels] = React.useState<Record<string, string>>({})
  const [typeColors, setTypeColors] = React.useState<Record<string, string | null>>({})
  const [typeIcons, setTypeIcons] = React.useState<Record<string, string | null>>({})
  const [reloadToken, setReloadToken] = React.useState(0)

  const fromTime = range.from.getTime()
  const toTime = range.to.getTime()
  const itemLimit = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : MAX_WINDOW_ITEMS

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
      setTypeLabels(labels)
      setTypeColors(colors)
      setTypeIcons(icons)
    }
    loadActivityTypes().catch(() => {
      if (cancelled || controller.signal.aborted) return
      setTypeLabels({})
      setTypeColors({})
      setTypeIcons({})
    })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [scopeVersion])

  React.useEffect(() => {
    setPayloads([])
    setExternalItems([])
    setExternalSourceFailures([])
  }, [scopeVersion])

  React.useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    async function loadInteractions() {
      setIsLoading(true)
      setError(null)
      try {
        const fetchWindow = getFetchWindow({ from: new Date(fromTime), to: new Date(toTime) })
        const result = await fetchCalendarCandidates(fetchWindow, controller.signal, itemLimit)
        if (cancelled) return
        setPayloads(result.payloads)
        setTruncated(result.truncated)
      } catch (err) {
        if (cancelled || controller.signal.aborted) return
        setPayloads([])
        setTruncated(false)
        setError(err instanceof Error ? err.message : '[internal] calendar interactions fetch failed')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    void loadInteractions()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [fromTime, toTime, itemLimit, reloadToken, scopeVersion])

  const sourceKey = JSON.stringify(externalSources.map(source => [source.id, source.labelKey]))
  const sourcesRef = React.useRef(externalSources)
  React.useEffect(() => { sourcesRef.current = externalSources }, [externalSources])
  React.useEffect(() => {
    const controller = new AbortController()
    const sources = sourcesRef.current
    const fetchWindow = getFetchWindow({ from: new Date(fromTime), to: new Date(toTime) })
    setExternalLoading(sources.length > 0)
    void fetchExternalCalendarItems(sources, fetchWindow, controller.signal)
      .then(externalResult => {
        if (controller.signal.aborted) return
        setExternalItems(externalResult.items)
        setExternalTruncated(externalResult.truncated)
        setExternalSourceFailures(externalResult.failedSources)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setExternalItems([])
        setExternalTruncated(false)
        setExternalSourceFailures(sources.map(({ id, labelKey }) => ({ id, labelKey })))
      })
      .finally(() => {
        if (!controller.signal.aborted) setExternalLoading(false)
      })
    return () => controller.abort()
  }, [fromTime, toTime, reloadToken, sourceKey, scopeVersion])

  const items = React.useMemo(() => {
    const expansionWindow = getFetchWindow({ from: new Date(fromTime), to: new Date(toTime) })
    const mapped: CalendarItem[] = []
    for (const payload of payloads) {
      const item = mapInteractionToCalendarItem(payload, typeColors)
      if (!item) continue
      mapped.push(...expandOccurrences(item, expansionWindow))
    }
    mapped.push(...externalItems.map((item) => projectDateOnlyExternalItem(item, timeZone)))
    return mapped
  }, [payloads, externalItems, typeColors, fromTime, toTime, timeZone])

  const refetch = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  return {
    items,
    isLoading: isLoading || externalLoading,
    error,
    truncated: truncated || externalTruncated,
    externalSourceFailures,
    typeLabels,
    typeColors,
    typeIcons,
    refetch,
  }
}
