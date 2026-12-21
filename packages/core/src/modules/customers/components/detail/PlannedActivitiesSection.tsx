'use client'
import { tourAnchorProps, type TourAnchorParams } from '@open-mercato/shared/lib/guided-tours/anchor'
import * as React from 'react'
import { Phone, Mail, Users, StickyNote, ListTodo, Clock, AlertCircle, CalendarClock, Check, MoreHorizontal, Plus } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayTime } from '@open-mercato/ui/primitives/date-format'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { ActivityBodyPreview } from './ActivityBodyPreview'
import type { InteractionSummary } from './types'
import { isSameDay, toLocalZonedDate } from '../../lib/localDay'
import { formatZonedDateParts } from '../../lib/displayDate'

const TYPE_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  call: Phone,
  email: Mail,
  meeting: Users,
  note: StickyNote,
  task: ListTodo,
}

interface PlannedActivitiesSectionProps {
  activities: InteractionSummary[]
  onComplete?: (id: string) => void
  onSchedule?: () => void
  onEdit?: (activity: InteractionSummary) => void
  onCancel?: (id: string) => void
  /** The last read failed. Rows already on screen stay, under the error. */
  loadFailed?: boolean
  onRetryLoad?: () => void
  /** Guided-tour anchor placed on the section card. */
  tourAnchor?: { anchor: string; params?: TourAnchorParams }
}

function PlannedRowMenu({
  activity,
  onEdit,
  onCancel,
}: {
  activity: InteractionSummary
  onEdit?: (activity: InteractionSummary) => void
  onCancel?: (id: string) => void
}) {
  const t = useT()
  if (!onEdit && !onCancel) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton type="button" variant="ghost" size="xs" aria-label={t('customers.timeline.more', 'More')} onClick={(e) => e.stopPropagation()}>
          <MoreHorizontal className="size-3.5" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-40 p-1">
        {onEdit ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-start text-xs"
            onClick={(event) => {
              event.stopPropagation()
              onEdit(activity)
            }}
          >
            {t('customers.timeline.planned.reschedule', 'Reschedule')}
          </Button>
        ) : null}
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-start text-xs text-destructive hover:text-destructive"
            onClick={(event) => {
              event.stopPropagation()
              onCancel(activity.id)
            }}
          >
            {t('customers.timeline.planned.cancel', 'Cancel')}
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

export function PlannedActivitiesSection({ activities, onComplete, onSchedule, onEdit, onCancel, loadFailed = false, onRetryLoad, tourAnchor }: PlannedActivitiesSectionProps) {
  const t = useT()
  const locale = useLocale()

  const loadFailure = loadFailed ? (
    <ErrorMessage
      label={t('customers.timeline.planned.loadFailed', 'Failed to load planned activities.')}
      action={onRetryLoad ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetryLoad}>
          {t('customers.activities.retry', 'Retry')}
        </Button>
      ) : undefined}
    />
  ) : null

  if (activities.length === 0 && !onSchedule) return loadFailure

  const now = new Date()

  const classified = activities.map((activity) => {
    const scheduledDate = activity.scheduledAt ? new Date(activity.scheduledAt) : null
    const isOverdue = scheduledDate ? scheduledDate < now : false
    return { ...activity, isOverdue }
  })

  const overdue = classified.filter((a) => a.isOverdue)
  const upcoming = classified.filter((a) => !a.isOverdue)

  return (
    <>
      {loadFailure}
      <div className="rounded-lg border bg-card" {...(tourAnchor ? tourAnchorProps(tourAnchor.anchor, tourAnchor.params) : {})}>
        {/* Header */}
        <div className={cn('flex flex-wrap items-center gap-2 px-4 py-3', activities.length > 0 && 'border-b')}>
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
            <CalendarClock className="size-4 text-muted-foreground" />
            {t('customers.timeline.planned.title', 'Planned activities')}
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
              {activities.length}
            </span>
            {overdue.length > 0 && (
              <span className="flex items-center gap-1 text-xs font-medium text-destructive">
                <AlertCircle className="size-3" />
                {overdue.length} {t('customers.timeline.planned.overdueCount', 'overdue')}
              </span>
            )}
          </div>
          {onSchedule && (
            <Button type="button" variant="outline" size="sm" className="ml-auto h-7 text-xs" onClick={onSchedule}>
              <Plus className="mr-1 size-3" />
              {t('customers.timeline.planned.schedule', 'Schedule')}
            </Button>
          )}
        </div>

        {/* Items */}
        <div className="divide-y">
          {overdue.map((activity) => {
            const TypeIcon = TYPE_ICONS[activity.interactionType]
            return (
              <div
                key={activity.id}
                className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 border-l-2 border-l-destructive px-4 py-3', onEdit && 'cursor-pointer hover:bg-accent/50 transition-colors')}
                onClick={onEdit ? () => onEdit(activity) : undefined}
                role={onEdit ? 'button' : undefined}
                tabIndex={onEdit ? 0 : undefined}
                onKeyDown={onEdit ? (event) => {
                  if (event.target === event.currentTarget && event.key === 'Enter') onEdit(activity)
                } : undefined}
              >
                <div className="flex items-center justify-center size-8 rounded-full bg-destructive/10 shrink-0">
                  {TypeIcon ? <TypeIcon className="size-4 text-destructive" /> : <AlertCircle className="size-4 text-destructive" />}
                </div>
                <div className="min-w-32 flex-1">
                  <div className="text-sm font-medium truncate">
                    {activity.title ?? (activity.body != null ? <ActivityBodyPreview activity={activity} /> : activity.interactionType)}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1 font-medium text-destructive">
                      {t('customers.timeline.planned.overdue', 'Overdue')}
                    </span>
                    <span>
                      {activity.scheduledAt ? formatRelativeOverdue(activity.scheduledAt, t) : ''}
                    </span>
                    {activity.authorName && (
                      <span>{activity.authorName}</span>
                    )}
                  </div>
                </div>
                {onComplete || onEdit || onCancel ? (
                  <div className="ml-auto flex shrink-0 items-center gap-3">
                    {onComplete && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={(event) => {
                          event.stopPropagation()
                          onComplete(activity.id)
                        }}
                      >
                        <Check className="mr-1 size-3" />
                        {t('customers.timeline.planned.markDone', 'Mark done')}
                      </Button>
                    )}
                    <PlannedRowMenu activity={activity} onEdit={onEdit} onCancel={onCancel} />
                  </div>
                ) : null}
              </div>
            )
          })}

          {upcoming.map((activity) => {
            const TypeIcon = TYPE_ICONS[activity.interactionType]
            return (
              <div
                key={activity.id}
                className={cn('flex items-center gap-3 px-4 py-3', onEdit && 'cursor-pointer hover:bg-accent/50 transition-colors')}
                onClick={onEdit ? () => onEdit(activity) : undefined}
                role={onEdit ? 'button' : undefined}
                tabIndex={onEdit ? 0 : undefined}
                onKeyDown={onEdit ? (event) => {
                  if (event.target === event.currentTarget && event.key === 'Enter') onEdit(activity)
                } : undefined}
              >
                <div className="flex items-center justify-center size-8 rounded-full bg-muted shrink-0">
                  {TypeIcon ? <TypeIcon className="size-4 text-muted-foreground" /> : <Clock className="size-4 text-muted-foreground" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium truncate">
                    {activity.title ?? (activity.body != null ? <ActivityBodyPreview activity={activity} /> : activity.interactionType)}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{activity.scheduledAt ? formatScheduledDate(activity.scheduledAt, t, locale) : ''}</span>
                    {activity.authorName && (
                      <span>{activity.authorName}</span>
                    )}
                  </div>
                </div>
                <PlannedRowMenu activity={activity} onEdit={onEdit} onCancel={onCancel} />
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}

function formatRelativeOverdue(isoString: string, t: TranslateFn): string {
  try {
    const date = new Date(isoString)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))
    if (diffDays <= 0) return t('customers.timeline.planned.overdueToday', 'due today')
    if (diffDays === 1) return t('customers.timeline.planned.overdueSince', 'since yesterday')
    return t('customers.timeline.planned.overdueDays', 'overdue {{days}} days', { days: diffDays })
  } catch {
    return ''
  }
}

function formatScheduledDate(isoString: string, t: TranslateFn, locale: string): string {
  try {
    const date = new Date(isoString)
    const tomorrow = toLocalZonedDate(new Date())
    tomorrow.setDate(tomorrow.getDate() + 1)

    const dayName = formatZonedDateParts(date, { weekday: 'short' }, locale)
    const dateStr = formatZonedDateParts(date, { day: 'numeric', month: 'short' }, locale)
    const timeStr = formatDisplayTime(date, locale) ?? ''

    if (isSameDay(toLocalZonedDate(date), tomorrow)) {
      return t('customers.timeline.planned.tomorrow', 'Tomorrow {{time}}', { time: timeStr })
    }
    return `${dayName}, ${dateStr}, ${timeStr}`
  } catch {
    return isoString
  }
}
