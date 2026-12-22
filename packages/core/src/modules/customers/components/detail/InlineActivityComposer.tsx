'use client'

import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import * as React from 'react'
import { SquarePen, Check, ChevronDown, ChevronUp, CalendarClock } from 'lucide-react'
import { z } from 'zod'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { formatLocalDisplayValue } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useDateFnsLocale } from '@open-mercato/ui/primitives/date-locale'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { usePersistedBooleanFlag } from '@open-mercato/ui/backend/crud/usePersistedBooleanFlag'
import { ACTIVITY_TYPES, ActivityTypeSelector, type ActivityType } from './ActivityTypeSelector'
import { resolveTaskTitle } from './taskTitle'
import { isSameDay } from '../../lib/localDay'
import { MiniWeekCalendar } from './MiniWeekCalendar'
import { runGuardedActivityWrite, type RetryAwareMutationRunner } from './activityRefresh'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')

const composerSchema = z.object({
  description: z.string().trim().min(1, 'customers.activityComposer.validation.descriptionRequired'),
})

interface InlineActivityComposerProps {
  entityType: 'company' | 'person' | 'deal'
  entityId: string
  dealId?: string | null
  onActivityCreated?: () => void
  runGuardedMutation?: RetryAwareMutationRunner
  useCanonicalInteractions?: boolean
  /** Host refresh signal forwarded to the week preview so it follows activities created, changed or deleted outside the composer. */
  refreshKey?: number
  /** Reports the day picked in the week preview so the host can seed its scheduling dialog. */
  onSelectedDayChange?: (day: Date | null) => void
}

export function InlineActivityComposer({
  entityType,
  entityId,
  dealId = null,
  onActivityCreated,
  runGuardedMutation,
  useCanonicalInteractions,
  refreshKey,
  onSelectedDayChange,
}: InlineActivityComposerProps) {
  const t = useT()
  const locale = useDateFnsLocale()
  const settings = useDateLocaleSettings()
  const calendarRefreshRef = React.useRef<(() => void) | null>(null)
  const [selectedDay, setSelectedDay] = React.useState<Date | null>(null)
  const [selectedType, setSelectedType] = React.useState<ActivityType | null>('call')
  const [description, setDescription] = React.useState('')
  const [activityDateTime, setActivityDateTime] = React.useState<Date | null>(null)
  const [datePickerOpen, setDatePickerOpen] = React.useState(false)
  const [agendaDraft, setAgendaDraft] = React.useState<Date | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const draftRef = React.useRef({ selectedType, description, activityDateTime })

  React.useEffect(() => {
    draftRef.current = { selectedType, description, activityDateTime }
  }, [selectedType, description, activityDateTime])

  const weekPreviewStorageKey = `om:inline-composer:week-preview:${entityType}`
  const { value: weekPreviewHidden, toggle: toggleWeekPreview } = usePersistedBooleanFlag(
    weekPreviewStorageKey,
    false,
  )

  const [clock, setClock] = React.useState(Date.now)
  React.useEffect(() => {
    if (!activityDateTime || activityDateTime.getTime() <= clock) return
    const delay = Math.min(activityDateTime.getTime() - Date.now(), 2_147_483_647)
    const timeout = window.setTimeout(() => setClock(Date.now()), delay)
    return () => window.clearTimeout(timeout)
  }, [activityDateTime, clock])

  const handleUseAgendaDay = (day: Date) => {
    const time = activityDateTime ?? new Date()
    const draft = new Date(day)
    draft.setHours(time.getHours(), time.getMinutes(), 0, 0)
    setAgendaDraft(draft)
    setDatePickerOpen(true)
  }

  const handleTypeSelect = React.useCallback((type: ActivityType) => {
    setSelectedType((previous) => (previous === type ? null : type))
    setErrors({})
  }, [])

  const handleReset = React.useCallback(() => {
    setDescription('')
    setActivityDateTime(null)
    setErrors({})
  }, [])

  const handleSave = React.useCallback(async () => {
    if (saving) return
    if (!selectedType) {
      setErrors({ type: t('customers.activityComposer.validation.typeRequired', 'Select an activity type') })
      return
    }

    const result = composerSchema.safeParse({ description })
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

    const submittedDraft = { selectedType, description, activityDateTime }
    try {
      const now = new Date()
      const activityTime = activityDateTime ?? now
      const isPlanned = activityTime > now
      const timestamp = activityTime.toISOString()
      const mutationPayload = {
        entityId,
        dealId,
        interactionType: selectedType,
        body: result.data.description,
        ...(selectedType === 'task' ? { title: resolveTaskTitle(null, result.data.description) } : {}),
        status: isPlanned ? 'planned' : 'done',
        occurredAt: isPlanned ? null : timestamp,
        scheduledAt: isPlanned ? timestamp : null,
      }
      const operation = () =>
        apiCallOrThrow('/api/customers/interactions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mutationPayload),
        })

      await runGuardedActivityWrite(
        runGuardedMutation,
        operation,
        mutationPayload,
        () => {
          const draft = draftRef.current
          if (
            draft.selectedType === submittedDraft.selectedType
            && draft.description === submittedDraft.description
            && draft.activityDateTime === submittedDraft.activityDateTime
          ) {
            handleReset()
          }
          calendarRefreshRef.current?.()
          onActivityCreated?.()
        },
        'InlineActivityComposer',
      )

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
      reportTelemetryError(error, { module: 'customers', code: 'customers.activity_composer_save_failed' })
      flash(t('customers.activityComposer.error', 'Failed to save activity'), 'error')
    } finally {
      setSaving(false)
    }
  }, [
    activityDateTime,
    description,
    dealId,
    entityId,
    handleReset,
    onActivityCreated,
    runGuardedMutation,
    saving,
    selectedType,
    t,
  ])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if (!datePickerOpen && !event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      handleSave()
    }
  }, [datePickerOpen, handleSave])

  const activity = ACTIVITY_TYPES.find(({ type }) => type === selectedType)
  const typeLabel = activity ? t(activity.labelKey, activity.fallback) : null
  const type = locale?.code === 'de' || locale?.code === 'pl' ? typeLabel : typeLabel?.toLocaleLowerCase(locale?.code)
  const planned = activityDateTime && activityDateTime.getTime() > clock
  const agendaTitle = t('customers.activityComposer.agenda', 'Agenda')
  const submitLabel = !type
    ? t('customers.activityComposer.saveActivity', 'Save activity')
    : !activityDateTime
      ? t('customers.activityComposer.logNow', 'Log {type} now', { type })
      : planned
        ? t('customers.activityComposer.plan', 'Schedule {type}', { type })
        : t('customers.activityComposer.log', 'Log {type}', { type })

  return (
    <div className="min-w-0 space-y-4">
      <section className="rounded-2xl border border-border/70 bg-card p-5" onKeyDown={handleKeyDown} {...tourAnchorProps('customers.person.add-activity')}>
        <h3 className="mb-4 flex items-center gap-2 text-base font-semibold text-foreground">
          <SquarePen className="size-4" />
          {t('customers.activityComposer.title', 'Add activity')}
        </h3>
        <ActivityTypeSelector selectedType={selectedType} onSelect={handleTypeSelect} />

        <div className="mt-4 grid items-start gap-3 sm:grid-cols-3">
          <FormField
            id="inline-activity-composer-description"
            label={t('customers.activityComposer.descriptionLabel', 'Description')}
            error={errors.description}
            className="min-w-0 sm:col-span-2"
          >
            <Textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('customers.activityComposer.descriptionPlaceholder', 'Add activity details')}
              rows={3}
              autoResize
              maxRows={9}
              className="min-h-18"
              {...tourAnchorProps('customers.person.call-notes')}
            />
          </FormField>
          <FormField
            label={t('customers.activityComposer.dateTime', 'Date and time')}
            description={t('customers.activityComposer.dateTimeHint', 'Past activities go to history. Future activities are planned.')}
            className="min-w-0"
          >
            <DatePicker
              withTime
              key={agendaDraft?.getTime() ?? 'composer'}
              value={agendaDraft ?? activityDateTime}
              onChange={(value) => {
                setClock(Date.now())
                setActivityDateTime(value)
              }}
              open={datePickerOpen}
              onOpenChange={(open) => {
                setDatePickerOpen(open)
                if (!open) setAgendaDraft(null)
              }}
              placeholder={t('customers.activityComposer.now', 'Now')}
              disabled={saving}
            />
          </FormField>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <div role="status" className="flex items-center gap-2 text-sm">
            <CalendarClock className="size-4 shrink-0 text-muted-foreground" />
            <div>
              <div className="font-medium">
                {activityDateTime
                  ? formatLocalDisplayValue(activityDateTime, { locale, settings, withTime: true })
                  : t('customers.activityComposer.now', 'Now')}
              </div>
              <div className="text-xs text-muted-foreground">
                {planned
                  ? t('customers.timeline.planned.title', 'Planned activities')
                  : t('customers.timeline.history.titleGeneric', 'Interaction history')}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {activityDateTime ? (
              <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setActivityDateTime(null)}>
                {t('customers.activityComposer.useNow', 'Use now')}
              </Button>
            ) : null}
            <Button type="button" size="sm" onClick={handleSave} disabled={saving || datePickerOpen || !selectedType || !description.trim()}>
              <Check className="size-4" />
              {saving ? t('customers.activityComposer.saving', 'Saving...') : submitLabel}
            </Button>
          </div>
        </div>
      </section>

      <section aria-label={agendaTitle} className="rounded-2xl border border-border/70 bg-card p-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-foreground">{agendaTitle}</h3>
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
              renderDayAction={(day) => {
                if (!type) return null
                const applied = activityDateTime && isSameDay(day, activityDateTime)
                const date = formatLocalDisplayValue(day, { locale, settings }) ?? ''
                return (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-auto max-w-full whitespace-normal py-2"
                    disabled={saving || !!applied}
                    onClick={() => handleUseAgendaDay(day)}
                  >
                    {applied
                      ? t('customers.activityComposer.daySelected', '{date} selected', { date })
                      : t('customers.activityComposer.useDay', 'Use {date} for {type}', { date, type })}
                  </Button>
                )
              }}
              onSelectedDayChange={(day) => {
                setSelectedDay(day)
                onSelectedDayChange?.(day)
              }}
            />
          </div>
        ) : null}
      </section>
    </div>
  )
}
