'use client'

import * as React from 'react'
import { SquarePen, Calendar, Check, ChevronDown, ChevronUp } from 'lucide-react'
import { z } from 'zod'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { usePersistedBooleanFlag } from '@open-mercato/ui/backend/crud/usePersistedBooleanFlag'
import { ActivityTypeSelector, type ActivityType } from './ActivityTypeSelector'
import { MiniWeekCalendar } from './MiniWeekCalendar'
import { toLocalDateTimeInput } from './utils'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

type GuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

const composerSchema = z.object({
  description: z.string().trim().min(1, 'customers.activityComposer.validation.descriptionRequired'),
  occurredAt: z.string().min(1).nullable(),
})

type TranslateFn = (key: string, fallback?: string, params?: Record<string, string>) => string

function formatDateBadge(isoLocal: string, t: TranslateFn, locale: string): string {
  if (!isoLocal) return ''
  const now = new Date()
  const date = new Date(isoLocal)
  const time = isoLocal.slice(11, 16)
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const dayLabel = isToday
    ? t('customers.activityComposer.today', 'Today')
    : new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(date)
  return `${dayLabel}, ${time}`
}

interface InlineActivityComposerProps {
  entityType: 'company' | 'person' | 'deal'
  entityId: string
  dealId?: string | null
  onActivityCreated?: () => void
  runGuardedMutation?: GuardedMutationRunner
  onScheduleRequested?: (selectedDate?: Date) => void
  useCanonicalInteractions?: boolean
  /** Host refresh signal forwarded to the week preview so it follows activities created, changed or deleted outside the composer. */
  refreshKey?: number
}

export function InlineActivityComposer({
  entityType,
  entityId,
  dealId = null,
  onActivityCreated,
  runGuardedMutation,
  onScheduleRequested,
  useCanonicalInteractions,
  refreshKey,
}: InlineActivityComposerProps) {
  const t = useT()
  const locale = useLocale()
  const calendarRefreshRef = React.useRef<(() => void) | null>(null)
  const [selectedDay, setSelectedDay] = React.useState<Date | null>(null)
  const [selectedType, setSelectedType] = React.useState<ActivityType | null>('call')
  const [description, setDescription] = React.useState('')
  const [defaultOccurredAt, setDefaultOccurredAt] = React.useState(() => toLocalDateTimeInput(new Date().toISOString()))
  const [occurredAt, setOccurredAt] = React.useState<string | null>(null)
  const [scheduledAt, setScheduledAt] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const descriptionRef = React.useRef<HTMLTextAreaElement>(null)
  const displayedOccurredAt = occurredAt ?? defaultOccurredAt

  const weekPreviewStorageKey = `om:inline-composer:week-preview:${entityType}`
  const { value: weekPreviewHidden, toggle: toggleWeekPreview } = usePersistedBooleanFlag(
    weekPreviewStorageKey,
    false,
  )

  const resizeDescription = React.useCallback(() => {
    const el = descriptionRef.current
    if (!el) return
    el.style.height = 'auto'
    const maxHeight = 200
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
  }, [])

  React.useEffect(() => {
    resizeDescription()
  }, [description, resizeDescription])

  const handleTypeSelect = React.useCallback((type: ActivityType) => {
    setSelectedType((previous) => (previous === type ? null : type))
    setErrors({})
  }, [])

  const handleReset = React.useCallback(() => {
    setDescription('')
    setDefaultOccurredAt(toLocalDateTimeInput(new Date().toISOString()))
    setOccurredAt(null)
    setScheduledAt('')
    setErrors({})
  }, [])

  const handleSave = React.useCallback(async () => {
    if (!selectedType) {
      setErrors({ type: t('customers.activityComposer.validation.typeRequired', 'Select an activity type') })
      return
    }

    const result = composerSchema.safeParse({ description, occurredAt })
    if (!result.success) {
      const fieldErrors: Record<string, string> = {}
      for (const issue of result.error.issues) {
        const field = issue.path[0]
        if (field) fieldErrors[String(field)] = t(issue.message)
      }
      setErrors(fieldErrors)
      return
    }

    setSaving(true)
    setErrors({})

    try {
      const mutationPayload = {
        entityId,
        dealId,
        interactionType: selectedType,
        body: description.trim(),
        status: scheduledAt ? 'planned' : 'done',
        occurredAt: scheduledAt ? null : new Date(occurredAt ?? Date.now()).toISOString(),
        scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : null,
      }
      const operation = () =>
        apiCallOrThrow('/api/customers/interactions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mutationPayload),
        })

      if (runGuardedMutation) {
        await runGuardedMutation(operation, mutationPayload)
      } else {
        await operation()
      }

      flash(
        t('customers.activityComposer.saved', {
          type: t(`customers.activityComposer.types.${selectedType}`),
        }),
        'success',
      )
      handleReset()
      calendarRefreshRef.current?.()
      onActivityCreated?.()
    } catch (error) {
      logger.error('customers.inlineActivityComposer.save failed', { err: error })
      flash(t('customers.activityComposer.error', 'Failed to save activity'), 'error')
    } finally {
      setSaving(false)
    }
  }, [
    description,
    dealId,
    entityId,
    handleReset,
    occurredAt,
    onActivityCreated,
    runGuardedMutation,
    scheduledAt,
    selectedType,
    t,
  ])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      handleSave()
    }
  }, [handleSave])

  return (
    <div className="rounded-2xl border border-border/70 bg-card p-5" onKeyDown={handleKeyDown}>
      {/* Header: title + save button */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold text-foreground">
          <SquarePen className="size-4" />
          {t('customers.activityComposer.title', 'Log activity')}
        </h3>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onScheduleRequested ? (
            <Button type="button" variant="outline" size="sm" onClick={() => onScheduleRequested(selectedDay ?? undefined)} disabled={saving}>
              <Calendar className="size-4" />
              {t('customers.activityComposer.schedule', 'Schedule')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={saving || !selectedType}
          >
            <Check className="size-4" />
            {saving
              ? t('customers.activityComposer.saving', 'Saving...')
              : t('customers.activityComposer.saveActivity', 'Save activity')}
          </Button>
        </div>
      </div>

      <ActivityTypeSelector selectedType={selectedType} onSelect={handleTypeSelect} />

      {/* Description + date row */}
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <label
            htmlFor="inline-activity-composer-description"
            className="mb-1 block text-xs font-medium text-muted-foreground"
          >
            {t('customers.activityComposer.descriptionLabel', 'Description')}
          </label>
          <textarea
            ref={descriptionRef}
            id="inline-activity-composer-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t('customers.activityComposer.descriptionPlaceholder', 'What happened?')}
            className="min-h-[72px] w-full resize-none rounded-lg border bg-background px-3 py-2.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            rows={3}
          />
          {errors.description ? (
            <p className="mt-1 text-xs text-destructive">{errors.description}</p>
          ) : null}
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 self-start rounded-lg border bg-background px-3 py-2.5 text-sm text-muted-foreground sm:mt-5">
          <Calendar className="size-4" />
          <span className="text-sm font-medium text-foreground">{formatDateBadge(displayedOccurredAt, t, locale)}</span>
          <input
            type="datetime-local"
            value={displayedOccurredAt}
            onChange={(event) => setOccurredAt(event.target.value)}
            className="sr-only"
          />
        </label>
      </div>

      <div className="mt-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t('customers.activityComposer.weekPreviewTitle', 'This week')}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={toggleWeekPreview}
            aria-expanded={!weekPreviewHidden}
            aria-controls="inline-activity-composer-week-preview"
            className="h-auto px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {weekPreviewHidden ? (
              <>
                <ChevronDown className="mr-1 size-3" />
                {t('customers.activityComposer.showWeekPreview', 'Show week preview')}
              </>
            ) : (
              <>
                <ChevronUp className="mr-1 size-3" />
                {t('customers.activityComposer.hideWeekPreview', 'Hide week preview')}
              </>
            )}
          </Button>
        </div>
        {!weekPreviewHidden ? (
          <div id="inline-activity-composer-week-preview">
            <MiniWeekCalendar
              entityId={entityId}
              useCanonicalInteractions={useCanonicalInteractions}
              refreshRef={calendarRefreshRef}
              refreshKey={refreshKey}
              selectedDay={selectedDay}
              onSelectedDayChange={setSelectedDay}
            />
          </div>
        ) : null}
      </div>

      {/* Scheduled for (optional) */}
      {scheduledAt || false ? (
        <div className="mt-3 flex items-center gap-2">
          <label className="text-xs text-muted-foreground">
            {t('customers.activityComposer.scheduledLabel', 'Scheduled for')}
          </label>
          <input
            type="datetime-local"
            value={scheduledAt}
            onChange={(event) => setScheduledAt(event.target.value)}
            className="rounded-md border bg-background px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      ) : null}
    </div>
  )
}
