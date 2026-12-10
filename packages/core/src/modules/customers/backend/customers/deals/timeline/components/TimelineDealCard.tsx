"use client"

import * as React from 'react'
import { useDraggable } from '@dnd-kit/core'
import { AlertTriangle, Calendar, CalendarX } from 'lucide-react'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { formatCurrency } from '../../../../../components/detail/utils'
import { isLostDealStatus, isOpenDealStatus, isWonDealStatus, type DealStatusVocabulary } from '../../../../../lib/dealStatus'
import { compareDateKeys, toUtcDateKey } from '../../../../../lib/dealsTimeline'
import type { DealTimelineItem } from '../../../../../lib/dealsTimelineTypes'

type Translator = ReturnType<typeof useT>

const utcDateFormatters = new Map<string, Intl.DateTimeFormat>()

function utcDateFormatterFor(locale: string | undefined): Intl.DateTimeFormat {
  const cacheKey = locale ?? ''
  const cached = utcDateFormatters.get(cacheKey)
  if (cached) return cached
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  } catch {
    formatter = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  }
  utcDateFormatters.set(cacheKey, formatter)
  return formatter
}

export function formatTimelineDate(value: string | null | undefined, locale?: string): string | null {
  const key = toUtcDateKey(value ?? null)
  if (!key) return null
  return utcDateFormatterFor(locale).format(new Date(`${key}T00:00:00.000Z`))
}

export function formatTimelineValue(amount: number | null, currency: string | null, locale?: string): string | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  if (currency) return formatCurrency(amount, currency, locale)
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(amount)
  } catch {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(amount)
  }
}

export function isTimelineDealOverdue(item: Pick<DealTimelineItem, 'status' | 'expectedCloseAt'>, todayKey: string, vocabulary?: DealStatusVocabulary): boolean {
  if (!isOpenDealStatus(item.status, vocabulary)) return false
  const key = toUtcDateKey(item.expectedCloseAt)
  return !!key && compareDateKeys(key, todayKey) < 0
}

export type TimelineClosedKind = 'won' | 'lost' | 'closed'

export function timelineClosedKind(status: string | null, vocabulary?: DealStatusVocabulary): TimelineClosedKind | null {
  if (isWonDealStatus(status, vocabulary)) return 'won'
  if (isLostDealStatus(status, vocabulary)) return 'lost'
  if (!isOpenDealStatus(status, vocabulary)) return 'closed'
  return null
}

export function timelineClosedLabel(t: Translator, kind: TimelineClosedKind): string {
  if (kind === 'won') return translateWithFallback(t, 'customers.deals.timeline.status.won', 'Won')
  if (kind === 'lost') return translateWithFallback(t, 'customers.deals.timeline.status.lost', 'Lost')
  return translateWithFallback(t, 'customers.deals.timeline.status.closed', 'Closed')
}

export const CLOSED_KIND_VARIANT: Record<TimelineClosedKind, StatusBadgeVariant> = {
  won: 'success',
  lost: 'error',
  closed: 'neutral',
}

export function timelineProbabilityVariant(value: number | null): StatusBadgeVariant {
  return typeof value === 'number' && value >= 70 ? 'success' : 'neutral'
}

export function hasNoPlannedActivity(item: Pick<DealTimelineItem, 'status' | 'openActivityCount'>, vocabulary?: DealStatusVocabulary): boolean {
  return item.openActivityCount === 0 && isOpenDealStatus(item.status, vocabulary)
}

export function buildTimelineCardAriaLabel(
  t: Translator,
  item: DealTimelineItem,
  todayKey: string,
  locale?: string,
  vocabulary?: DealStatusVocabulary,
): string {
  const parts: string[] = []
  parts.push(item.title || translateWithFallback(t, 'customers.deals.pipeline.untitled', 'Untitled deal'))
  if (item.primaryCompany?.label) parts.push(item.primaryCompany.label)
  const value = formatTimelineValue(item.valueAmount, item.valueCurrency, locale)
  if (value) parts.push(value)
  const date = formatTimelineDate(item.expectedCloseAt, locale)
  if (date) {
    parts.push(translateWithFallback(t, 'customers.deals.timeline.card.closes', 'closes {date}', { date }))
  }
  if (isTimelineDealOverdue(item, todayKey, vocabulary)) {
    parts.push(translateWithFallback(t, 'customers.deals.timeline.card.overdue', 'overdue'))
  }
  const closed = timelineClosedKind(item.status, vocabulary)
  if (closed) parts.push(timelineClosedLabel(t, closed))
  if (hasNoPlannedActivity(item, vocabulary)) {
    parts.push(translateWithFallback(t, 'customers.deals.timeline.card.noPlannedActivity', 'No planned activity'))
  }
  return parts.join(', ')
}

function probabilityLabel(value: number | null): string | null {
  if (typeof value !== 'number' || Number.isNaN(value)) return null
  return `${Math.min(Math.max(Math.round(value), 0), 100)}%`
}

export type TimelineDealCardProps = {
  item: DealTimelineItem
  laneKey: string
  column: number
  todayKey: string
  vocabulary?: DealStatusVocabulary
  accentClass: string
  ownerLabel?: string | null
  canDrag: boolean
  dragDisabledHint?: string | null
  canOpenInNewTab: boolean
  onOpen: (item: DealTimelineItem, element: HTMLElement) => void
}

export function withoutAriaDisabled<T extends { 'aria-disabled'?: unknown }>(attributes: T): Omit<T, 'aria-disabled'> {
  const next: Partial<T> = { ...attributes }
  delete next['aria-disabled']
  return next as Omit<T, 'aria-disabled'>
}

function TimelineDealCardImpl({
  item,
  laneKey,
  column,
  todayKey,
  vocabulary,
  accentClass,
  ownerLabel,
  canDrag,
  dragDisabledHint,
  canOpenInNewTab,
  onOpen,
}: TimelineDealCardProps): React.ReactElement {
  const t = useT()
  const locale = useLocale()
  const dragHintId = React.useId()
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: item.id,
    data: { type: 'timeline-deal', laneKey, column, item },
    disabled: !canDrag,
  })
  const showDragHint = !canDrag && !!dragDisabledHint
  const overdue = isTimelineDealOverdue(item, todayKey, vocabulary)
  const closedKind = timelineClosedKind(item.status, vocabulary)
  const dateLabel = formatTimelineDate(item.expectedCloseAt, locale)
  const valueLabel = formatTimelineValue(item.valueAmount, item.valueCurrency, locale)
  const probability = probabilityLabel(item.probability)
  const ariaLabel = buildTimelineCardAriaLabel(t, item, todayKey, locale, vocabulary)
  const title = item.title || translateWithFallback(t, 'customers.deals.pipeline.untitled', 'Untitled deal')

  const openInNewTab = () => {
    window.open(`/backend/customers/deals/${encodeURIComponent(item.id)}`, '_blank', 'noopener')
  }

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && canOpenInNewTab) {
      event.preventDefault()
      openInNewTab()
      return
    }
    onOpen(item, event.currentTarget)
  }

  const handleAuxClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 1 || !canOpenInNewTab) return
    event.preventDefault()
    openInNewTab()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' && !isDragging) {
      event.preventDefault()
      onOpen(item, event.currentTarget)
      return
    }
    listeners?.onKeyDown?.(event)
  }

  const noPlannedActivity = hasNoPlannedActivity(item, vocabulary)
  const noPlannedActivityLabel = translateWithFallback(t, 'customers.deals.timeline.card.noPlannedActivity', 'No planned activity')

  return (
    <div
      ref={setNodeRef}
      {...withoutAriaDisabled(attributes)}
      {...listeners}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-describedby={[attributes['aria-describedby'], showDragHint ? dragHintId : null].filter(Boolean).join(' ') || undefined}
      aria-roledescription={translateWithFallback(t, 'customers.deals.timeline.card.roledescription', 'deal card')}
      title={showDragHint ? dragDisabledHint ?? undefined : undefined}
      data-timeline-card="true"
      data-deal-id={item.id}
      data-lane-key={laneKey}
      data-column={column}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
      className={`group relative flex min-h-18 w-full flex-col gap-1 overflow-hidden rounded-md border border-border bg-card py-2 pl-3 pr-2.5 text-left shadow-xs transition-shadow focus-visible:outline-none focus-visible:shadow-focus ${
        isDragging ? 'opacity-40' : 'hover:shadow-sm'
      } ${canDrag ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'} ${closedKind ? 'opacity-70' : ''}`}
    >
      {showDragHint ? (
        <span id={dragHintId} className="sr-only">
          {dragDisabledHint}
        </span>
      ) : null}
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-1 ${accentClass}`} />
      <div className="flex items-start justify-between gap-2">
        <span className="line-clamp-2 min-w-0 flex-1 break-words hyphens-auto text-sm font-semibold leading-snug text-foreground">
          {title}
        </span>
        {closedKind ? (
          <StatusBadge variant={CLOSED_KIND_VARIANT[closedKind]} className="shrink-0">
            {timelineClosedLabel(t, closedKind)}
          </StatusBadge>
        ) : probability ? (
          <StatusBadge variant={timelineProbabilityVariant(item.probability)} className="shrink-0">
            {probability}
          </StatusBadge>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs leading-normal">
        <span className="whitespace-nowrap font-medium text-foreground">{valueLabel ?? '—'}</span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {noPlannedActivity ? (
            <span
              data-testid="timeline-card-no-activity"
              title={noPlannedActivityLabel}
              aria-hidden="true"
              className="inline-flex items-center text-status-warning-icon"
            >
              <CalendarX className="size-3" />
            </span>
          ) : null}
          {dateLabel ? (
            <span
              className={`inline-flex items-center gap-1 ${
                overdue ? 'font-semibold text-status-error-text' : 'text-muted-foreground'
              }`}
            >
              {overdue ? (
                <AlertTriangle className="size-3" aria-hidden="true" />
              ) : (
                <Calendar className="size-3" aria-hidden="true" />
              )}
              {dateLabel}
            </span>
          ) : null}
        </span>
      </div>
      {item.primaryCompany?.label || ownerLabel ? (
        <div className="flex items-center justify-between gap-2 text-xs leading-normal text-muted-foreground">
          <span className="truncate">{item.primaryCompany?.label ?? ''}</span>
          {ownerLabel ? <Avatar label={ownerLabel} size="xs" ariaLabel={ownerLabel} /> : null}
        </div>
      ) : null}
    </div>
  )
}

export const TimelineDealCard = React.memo(TimelineDealCardImpl)

export function TimelineDealCardPreview({
  item,
  todayKey,
  vocabulary,
  accentClass,
  hint,
}: {
  item: DealTimelineItem
  todayKey: string
  vocabulary?: DealStatusVocabulary
  accentClass: string
  hint: { date: string; shift: string } | null
}): React.ReactElement {
  const t = useT()
  const locale = useLocale()
  const dateLabel = formatTimelineDate(item.expectedCloseAt, locale)
  const overdue = isTimelineDealOverdue(item, todayKey, vocabulary)
  return (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <div className="relative flex flex-col gap-1 overflow-hidden rounded-md border border-accent-indigo bg-card py-2 pl-3 pr-2.5 shadow-md">
        <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-1 ${accentClass}`} />
        <span className="line-clamp-2 break-words hyphens-auto text-sm font-semibold leading-snug text-foreground">
          {item.title || translateWithFallback(t, 'customers.deals.pipeline.untitled', 'Untitled deal')}
        </span>
        {dateLabel ? (
          <span className={`text-xs ${overdue ? 'text-status-error-text' : 'text-muted-foreground'}`}>{dateLabel}</span>
        ) : null}
      </div>
      {hint ? (
        <span className="flex flex-col self-start rounded-md bg-foreground px-2 py-1 text-xs font-medium text-background shadow-md">
          <span>{hint.date}</span>
          <span>{hint.shift}</span>
        </span>
      ) : null}
    </div>
  )
}
