'use client'

import * as React from 'react'
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { differenceInCalendarWeeks } from 'date-fns'
import { fromZonedTime } from 'date-fns-tz'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { FirstDayOfWeek } from '@open-mercato/shared/lib/date-locale/types'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { isCanceledInteractionStatus, isTerminalInteractionStatus } from '../../lib/interactionStatus'
import { formatDisplayTime } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings, useDisplayTimeZone, useWeekStartsOn } from '@open-mercato/ui/primitives/date-locale-settings'
import type { InteractionSummary } from './types'
import { loadLegacyActivitiesInRange } from './legacyActivities'
import { isSameDay, toLocalZonedDate } from '../../lib/localDay'

interface MiniWeekCalendarProps {
  entityId: string
  useCanonicalInteractions?: boolean
  refreshRef?: React.RefObject<(() => void) | null>
  /** Host refresh signal: the week reloads whenever it changes (an activity was created, changed or deleted elsewhere on the page). */
  refreshKey?: number
  selectedDay?: Date | null
  renderDayAction?: (day: Date) => React.ReactNode
  onSelectedDayChange?: (day: Date | null) => void
}

export function getWeekDays(baseDate: Date, weekStartsOn: FirstDayOfWeek): Date[] {
  const day = baseDate.getDay()
  const weekStart = new Date(baseDate)
  weekStart.setDate(baseDate.getDate() - ((day - weekStartsOn + 7) % 7))
  weekStart.setHours(0, 0, 0, 0)
  const days: Date[] = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(weekStart)
    d.setDate(weekStart.getDate() + i)
    days.push(d)
  }
  return days
}

function getDayLabelsByWeekday(t: ReturnType<typeof useT>): string[] {
  return [
    t('customers.calendar.day.sun', 'SUN'),
    t('customers.calendar.day.mon', 'MON'),
    t('customers.calendar.day.tue', 'TUE'),
    t('customers.calendar.day.wed', 'WED'),
    t('customers.calendar.day.thu', 'THU'),
    t('customers.calendar.day.fri', 'FRI'),
    t('customers.calendar.day.sat', 'SAT'),
  ]
}

const INTERACTION_TYPE_COLORS: Record<string, string> = {
  call: 'bg-chart-orange',
  email: 'bg-chart-blue',
  meeting: 'bg-chart-emerald',
  task: 'bg-chart-violet',
  note: 'bg-muted-foreground',
}

const INTERACTION_TYPE_FALLBACK_COLOR = 'bg-chart-orange'

function dotColorForType(type: string, isToday: boolean): string {
  if (isToday) return 'bg-background'
  return INTERACTION_TYPE_COLORS[type] ?? INTERACTION_TYPE_FALLBACK_COLOR
}

export function MiniWeekCalendar({
  entityId,
  useCanonicalInteractions = true,
  refreshRef,
  refreshKey = 0,
  selectedDay: controlledSelectedDay,
  renderDayAction,
  onSelectedDayChange,
}: MiniWeekCalendarProps) {
  const t = useT()
  const locale = useLocale()
  const formatLocale = useDateLocaleSettings().locale ?? locale
  const timeZone = useDisplayTimeZone()
  const weekStartsOn = useWeekStartsOn()
  const today = React.useMemo(() => toLocalZonedDate(new Date()), [])
  const [weekOffset, setWeekOffset] = React.useState(() =>
    controlledSelectedDay ? differenceInCalendarWeeks(controlledSelectedDay, today, { weekStartsOn }) : 0,
  )
  const [events, setEvents] = React.useState<InteractionSummary[]>([])

  const baseDate = React.useMemo(() => {
    const d = new Date(today)
    d.setDate(d.getDate() + weekOffset * 7)
    return d
  }, [today, weekOffset])

  const weekDays = React.useMemo(() => getWeekDays(baseDate, weekStartsOn), [baseDate, weekStartsOn])
  const weekStart = weekDays[0]
  const weekEnd = weekDays[6]

  const monthLabel = React.useMemo(() => {
    const month = new Intl.DateTimeFormat(formatLocale, { month: 'long', year: 'numeric' }).format(baseDate)
    return weekOffset === 0
      ? t('customers.calendar.thisWeek', 'This week') + ' — ' + month
      : month
  }, [baseDate, formatLocale, t, weekOffset])

  const [localRefreshKey, setLocalRefreshKey] = React.useState(0)
  const refresh = React.useCallback(() => setLocalRefreshKey((k) => k + 1), [])

  React.useEffect(() => {
    if (refreshRef) (refreshRef as React.MutableRefObject<(() => void) | null>).current = refresh
  }, [refresh, refreshRef])

  React.useEffect(() => {
    if (!entityId) return
    const controller = new AbortController()
    const rangeStartWallClock = new Date(weekStart)
    rangeStartWallClock.setHours(0, 0, 0, 0)
    const rangeEndWallClock = new Date(weekEnd)
    rangeEndWallClock.setDate(rangeEndWallClock.getDate() + 2)
    rangeEndWallClock.setHours(23, 59, 59, 999)
    const rangeStart = fromZonedTime(rangeStartWallClock, timeZone)
    const rangeEnd = fromZonedTime(rangeEndWallClock, timeZone)

    function isWithinRange(item: InteractionSummary): boolean {
      const rawDate = item.scheduledAt ?? item.occurredAt ?? item.createdAt
      if (!rawDate) return false
      const eventDate = new Date(rawDate)
      if (Number.isNaN(eventDate.getTime())) return false
      return eventDate >= rangeStart && eventDate <= rangeEnd
    }

    async function loadCanonicalInteractions(): Promise<InteractionSummary[]> {
      const items: InteractionSummary[] = []
      let cursor: string | undefined
      do {
        const params = new URLSearchParams({
          entityId,
          sortField: 'occurredAt',
          sortDir: 'desc',
          limit: '100',
          excludeInteractionType: 'task',
          from: rangeStart.toISOString(),
          to: rangeEnd.toISOString(),
        })
        if (cursor) params.set('cursor', cursor)
        const payload = await readApiResultOrThrow<{
          items?: InteractionSummary[]
          nextCursor?: string
        }>(`/api/customers/interactions?${params.toString()}`, { signal: controller.signal })
        const pageItems = Array.isArray(payload?.items) ? payload.items : []
        items.push(...pageItems)
        cursor = typeof payload?.nextCursor === 'string' ? payload.nextCursor : undefined
      } while (cursor)
      return items.filter(isWithinRange)
    }

    void (async () => {
      try {
        const canonicalItems = await loadCanonicalInteractions()
        if (useCanonicalInteractions) {
          setEvents(canonicalItems)
          return
        }
        const legacyItems = await loadLegacyActivitiesInRange({
          entityId,
          rangeStart,
          isWithinRange,
          signal: controller.signal,
        })
        const seen = new Set<string>()
        const merged: InteractionSummary[] = []
        for (const item of [...canonicalItems, ...legacyItems]) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
        setEvents(merged.filter(isWithinRange))
      } catch {
        setEvents([])
      }
    })()
    return () => controller.abort()
  }, [entityId, weekStart, weekEnd, timeZone, useCanonicalInteractions, refreshKey, localRefreshKey])

  const eventsByDay = React.useMemo(() => {
    const map = new Map<string, InteractionSummary[]>()
    for (const event of events) {
      const dateStr = event.scheduledAt ?? event.occurredAt ?? event.createdAt
      if (!dateStr) continue
      const key = toLocalZonedDate(dateStr).toDateString()
      const list = map.get(key) ?? []
      list.push(event)
      map.set(key, list)
    }
    return map
  }, [events])

  // Selected day for summary (defaults to today)
  const [internalSelectedDay, setSelectedDay] = React.useState<Date | null>(null)
  const selectedDay = controlledSelectedDay === undefined ? internalSelectedDay : controlledSelectedDay
  const activeDay = selectedDay && weekDays.some((day) => isSameDay(day, selectedDay)) ? selectedDay : baseDate

  const selectDay = (day: Date | null) => {
    setSelectedDay(day)
    onSelectedDayChange?.(day)
  }

  const changeWeek = (direction: number) => {
    setWeekOffset((offset) => offset + direction)
    if (renderDayAction) {
      const nextDay = new Date(activeDay)
      nextDay.setDate(nextDay.getDate() + direction * 7)
      selectDay(nextDay)
    }
  }

  // Collect events for the active day + tomorrow for the summary list
  const summaryEvents = React.useMemo(() => {
    const result: Array<{ event: InteractionSummary; dayLabel: string; isToday: boolean }> = []
    for (let offset = 0; offset <= 2 && result.length < 3; offset++) {
      const d = new Date(activeDay)
      d.setDate(d.getDate() + offset)
      const dayEvents = eventsByDay.get(d.toDateString()) ?? []
      const isActiveDay = offset === 0
      const label = isActiveDay
        ? ''
        : offset === 1
          ? t('customers.calendar.tomorrow', 'Tomorrow') + ' '
          : new Intl.DateTimeFormat(formatLocale, { weekday: 'short' }).format(d) + ' '
      for (const ev of dayEvents) {
        if (result.length >= 3) break
        result.push({ event: ev, dayLabel: label, isToday: isActiveDay })
      }
    }
    return result
  }, [eventsByDay, activeDay, formatLocale, t])

  const dayLabelsByWeekday = getDayLabelsByWeekday(t)
  const dayLabels = weekDays.map((day) => dayLabelsByWeekday[day.getDay()])

  return (
    <div className="rounded-lg border border-border/60 p-4">
      {/* Header */}
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Calendar className="size-4 text-muted-foreground" />
          {monthLabel}
        </div>
        <div className="flex items-center gap-1">
          <IconButton type="button" variant="ghost" size="xs" onClick={() => changeWeek(-1)} aria-label={t('customers.calendar.previousWeek', 'Previous week')}>
            <ChevronLeft className="size-3.5" />
          </IconButton>
          <IconButton type="button" variant="ghost" size="xs" onClick={() => changeWeek(1)} aria-label={t('customers.calendar.nextWeek', 'Next week')}>
            <ChevronRight className="size-3.5" />
          </IconButton>
        </div>
      </div>

      {/* Day headers */}
      <div className="grid grid-cols-7 mb-1">
        {dayLabels.map((label) => (
          <div key={label} className="text-center text-xs font-medium text-muted-foreground">
            {label}
          </div>
        ))}
      </div>

      {/* Day cells — bordered grid like Figma */}
      <div role="group" aria-label={monthLabel} className="grid grid-cols-7 overflow-hidden rounded-lg border">
        {weekDays.map((day) => {
          const isSelected = isSameDay(day, activeDay)
          const dayEvents = eventsByDay.get(day.toDateString()) ?? []
          const hasEvents = dayEvents.length > 0
          return (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              key={day.toISOString()}
              aria-pressed={isSelected}
              onClick={() => selectDay(!renderDayAction && selectedDay && isSameDay(day, selectedDay) ? null : day)}
              className={cn(
                'h-auto min-w-0 flex flex-col items-center border-r last:border-r-0 px-0 py-3 text-sm transition-colors cursor-pointer rounded-none',
                isSelected ? 'bg-foreground text-background font-bold' : 'hover:bg-accent/50',
              )}
            >
              <span className="text-base">{day.getDate()}</span>
              {hasEvents && (
                <div className="mt-1 flex gap-0.5">
                  {dayEvents.slice(0, 3).map((ev, i) => (
                    <span
                      key={i}
                      className={cn(
                        'size-1 rounded-full',
                        dotColorForType(ev.interactionType, isSelected),
                      )}
                    />
                  ))}
                </div>
              )}
            </Button>
          )
        })}
      </div>

      {/* Day summary — events for selected/active day + upcoming */}
      {summaryEvents.length > 0 && (
        <div className="mt-3 space-y-1.5 border-t pt-3">
          {summaryEvents.map(({ event, dayLabel, isToday: isActiveDay }) => {
            const dateStr = event.scheduledAt ?? event.occurredAt ?? event.createdAt
            const time = dateStr ? formatDisplayTime(dateStr, locale) ?? '' : ''
            const isCanceled = isCanceledInteractionStatus(event.status)
            return (
              <div key={event.id} className="flex items-center gap-2 text-xs">
                <span className={cn('size-1.5 rounded-full shrink-0', INTERACTION_TYPE_COLORS[event.interactionType] ?? (isActiveDay ? INTERACTION_TYPE_FALLBACK_COLOR : 'bg-muted-foreground'))} />
                <span className="font-semibold text-muted-foreground shrink-0">
                  {dayLabel}{time}
                </span>
                <span className={cn('min-w-0 truncate', isCanceled && 'text-muted-foreground line-through')}>
                  {event.title ?? event.body ?? event.interactionType}
                </span>
                {isTerminalInteractionStatus(event.status) ? (
                  <StatusBadge variant={isCanceled ? 'neutral' : 'success'} className="shrink-0">
                    {isCanceled
                      ? t('customers.interactions.status.canceled', 'Canceled')
                      : t('customers.interactions.status.done', 'Done')}
                  </StatusBadge>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
      {renderDayAction ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {!(eventsByDay.get(activeDay.toDateString())?.length) ? (
            <span className="text-xs text-muted-foreground">
              {t('customers.activities.card.empty', 'Nothing scheduled for this day.')}
            </span>
          ) : null}
          {renderDayAction(activeDay)}
        </div>
      ) : null}
    </div>
  )
}
