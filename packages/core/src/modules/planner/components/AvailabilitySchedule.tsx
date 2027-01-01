"use client"

import * as React from 'react'
import { ScheduleView, type ScheduleItem, type ScheduleRange, type ScheduleViewMode, type ScheduleSlot } from '@open-mercato/ui/backend/schedule'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { createCrud, deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { loadAvailability } from './loadAvailability'
import { formatDuration, zonedWeekday, zonedWallDate, zonedWallTimeToInstant } from '../lib/availabilityTimezone'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { GanttChart } from 'lucide-react'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'

type AvailabilityRepeat = 'once' | 'daily' | 'weekly'

export type AvailabilityRule = {
  id: string
  subjectType: 'resource' | 'member'
  subjectId: string
  timezone: string
  rrule: string
  exdates: string[]
  kind?: 'availability' | 'unavailability'
  note?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  updated_at?: string | null
}

export type AvailabilityScheduleItemBuilder = (params: {
  availabilityRules: AvailabilityRule[]
  translate: (key: string, fallback?: string) => string
}) => ScheduleItem[]

export type AvailabilityScheduleProps = {
  subjectType: 'member' | 'resource'
  subjectId: string
  labelPrefix: string
  mode?: 'availability' | 'unavailability'
  buildScheduleItems: AvailabilityScheduleItemBuilder
}

type AvailabilityFormValues = {
  timezone: string
  startAt: string
  endAt: string
  repeat: AvailabilityRepeat
  exdates: string[]
}

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

function formatDateTimeLocal(value: Date, zone: string): string {
  return zonedWallDate(value, zone).toISOString().slice(0, 16)
}

function parseDateTimeLocal(value: string, zone: string): Date | null {
  const [day, time] = value.split('T')
  return day && time ? zonedWallTimeToInstant(day, time, zone) : null
}

function buildAvailabilityRrule(start: Date, end: Date, repeat: AvailabilityRepeat, zone: string): string {
  const dtStart = start.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000))
  const duration = formatDuration(durationMinutes)
  let rule = ''
  if (repeat === 'once') {
    rule = 'FREQ=DAILY;COUNT=1'
  } else if (repeat === 'weekly') {
    const dayCode = DAY_CODES[zonedWeekday(start, zone)]
    rule = `FREQ=WEEKLY;BYDAY=${dayCode}`
  } else {
    rule = 'FREQ=DAILY'
  }
  return `DTSTART:${dtStart}\nDURATION:${duration}\nRRULE:${rule}`
}

function normalizeExdatesInput(value: unknown, zone: string): string[] {
  const list: unknown[] = Array.isArray(value) ? value : []
  return list.flatMap((entry) => {
    if (typeof entry !== 'string' || !entry) return []
    if (/^\d{4}-\d{2}-\d{2}$/.test(entry)) return [entry]
    const instant = parseDateTimeLocal(entry, zone)
    return instant ? [instant.toISOString()] : []
  })
}

export function AvailabilitySchedule({
  subjectType,
  subjectId,
  labelPrefix,
  mode = 'availability',
  buildScheduleItems,
}: AvailabilityScheduleProps) {
  const t = useT()
  const dialogRef = React.useRef<HTMLDivElement | null>(null)
  const [availabilityRules, setAvailabilityRules] = React.useState<AvailabilityRule[]>([])
  const [availabilityLoading, setAvailabilityLoading] = React.useState(true)
  const [availabilityError, setAvailabilityError] = React.useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [editingRule, setEditingRule] = React.useState<AvailabilityRule | null>(null)
  const [scheduleView, setScheduleView] = React.useState<ScheduleViewMode>('week')
  const [timezone, setTimezone] = React.useState<string>(() => resolveDisplayTimeZone())
  const [range, setRange] = React.useState<ScheduleRange>(() => {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const end = new Date(start.getTime() + 6 * 24 * 60 * 60 * 1000)
    return { start, end }
  })
  const [slotSeed, setSlotSeed] = React.useState<ScheduleSlot | null>(null)

  const refreshAvailability = React.useCallback(async () => {
    if (!subjectId) return
    setAvailabilityLoading(true)
    setAvailabilityError(null)
    try {
      const items = await loadAvailability<AvailabilityRule>(
        subjectType, subjectId, t(`${labelPrefix}.availability.error.load`, 'Failed to load availability.'),
      )
      setAvailabilityRules(items)
    } catch (error) {
      reportTelemetryError(error, { module: 'planner', code: 'planner.schedule_load_failed' })
      const message = error instanceof Error
        ? error.message
        : t(`${labelPrefix}.availability.error.load`, 'Failed to load availability.')
      setAvailabilityError(message)
    } finally {
      setAvailabilityLoading(false)
    }
  }, [labelPrefix, subjectId, subjectType, t])

  React.useEffect(() => {
    void refreshAvailability()
  }, [refreshAvailability])

  const scheduleItems = React.useMemo(
    () => buildScheduleItems({ availabilityRules, translate: t }),
    [availabilityRules, buildScheduleItems, t],
  )

  const ruleMap = React.useMemo(
    () => new Map(availabilityRules.map((rule) => [rule.id, rule])),
    [availabilityRules],
  )

  const availabilityLabels = React.useMemo(() => {
    const modeBase = `${labelPrefix}.${mode}`
    const availabilityBase = `${labelPrefix}.availability`
    const isUnavailable = mode === 'unavailability'
    return {
      sectionTitle: t(`${labelPrefix}.availability.section.title`, 'Availability'),
      addAction: t(
        `${modeBase}.actions.add`,
        isUnavailable ? 'Add unavailability' : 'Add availability',
      ),
      editTitle: t(
        `${modeBase}.form.title.edit`,
        isUnavailable ? 'Edit unavailability' : 'Edit availability',
      ),
      createTitle: t(
        `${modeBase}.form.title.create`,
        isUnavailable ? 'Add unavailability' : 'Add availability',
      ),
      createError: t(
        `${modeBase}.form.errors.create`,
        isUnavailable ? 'Failed to create unavailability.' : 'Failed to create availability.',
      ),
      updateError: t(
        `${modeBase}.form.errors.update`,
        isUnavailable ? 'Failed to update unavailability.' : 'Failed to update availability.',
      ),
      deleteError: t(
        `${modeBase}.form.errors.delete`,
        isUnavailable ? 'Failed to delete unavailability.' : 'Failed to delete availability.',
      ),
      createdFlash: t(
        `${modeBase}.form.flash.created`,
        isUnavailable ? 'Unavailability created.' : 'Availability created.',
      ),
      updatedFlash: t(
        `${modeBase}.form.flash.updated`,
        isUnavailable ? 'Unavailability updated.' : 'Availability updated.',
      ),
      deletedFlash: t(
        `${modeBase}.form.flash.deleted`,
        isUnavailable ? 'Unavailability deleted.' : 'Availability deleted.',
      ),
      startLabel: t(`${availabilityBase}.form.fields.start`, 'Start'),
      endLabel: t(`${availabilityBase}.form.fields.end`, 'End'),
      repeatLabel: t(`${availabilityBase}.form.fields.repeat`, 'Repeat'),
      timezoneLabel: t(`${availabilityBase}.form.fields.timezone`, 'Timezone'),
      exdatesLabel: t(`${modeBase}.form.fields.exdates`, 'Exceptions'),
      exdatesHelp: t(
        `${modeBase}.form.fields.exdates.help`,
        isUnavailable ? 'Exclude these dates from unavailability.' : 'Exclude these dates from availability.',
      ),
      exdatesAdd: t(`${availabilityBase}.form.fields.exdates.add`, 'Add exception'),
      exdatesRemove: t(`${availabilityBase}.form.fields.exdates.remove`, 'Remove'),
      invalidDates: t(`${availabilityBase}.form.errors.invalidDates`, 'Start and end times are required.'),
      invalidRange: t(`${availabilityBase}.form.errors.invalidRange`, 'End time must be after start.'),
      submitCreate: t(`${availabilityBase}.form.actions.create`, 'Create'),
      submitSave: t(`${availabilityBase}.form.actions.save`, 'Save'),
    }
  }, [labelPrefix, mode, t])

  const scheduleLoading = availabilityLoading
  const scheduleError = availabilityError

  const repeatOptions = React.useMemo(() => ([
    { value: 'once', label: t(`${labelPrefix}.availability.repeat.once`, 'Once') },
    { value: 'daily', label: t(`${labelPrefix}.availability.repeat.daily`, 'Daily') },
    { value: 'weekly', label: t(`${labelPrefix}.availability.repeat.weekly`, 'Weekly') },
  ]), [labelPrefix, t])

  const availabilityFields = React.useMemo<CrudField[]>(() => [
    {
      id: 'startAt',
      label: availabilityLabels.startLabel,
      type: 'custom',
      component: ({ value, setValue }) => (
        <Input
          type="datetime-local"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => setValue(event.target.value)}
        />
      ),
    },
    {
      id: 'endAt',
      label: availabilityLabels.endLabel,
      type: 'custom',
      component: ({ value, setValue }) => (
        <Input
          type="datetime-local"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => setValue(event.target.value)}
        />
      ),
    },
    {
      id: 'repeat',
      label: availabilityLabels.repeatLabel,
      type: 'select',
      options: repeatOptions.map((option) => ({ value: option.value, label: option.label })),
    },
    {
      id: 'timezone',
      label: availabilityLabels.timezoneLabel,
      type: 'text',
    },
    {
      id: 'exdates',
      label: availabilityLabels.exdatesLabel,
      description: availabilityLabels.exdatesHelp,
      type: 'custom',
      component: ({ value, setValue }) => {
        const list = Array.isArray(value) ? value.map(String) : []
        return (
          <div className="space-y-2">
            {list.map((entry, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  type={entry.length === 10 ? 'date' : 'datetime-local'}
                  aria-label={availabilityLabels.exdatesLabel}
                  value={entry}
                  onChange={(event) => setValue(list.map((item, i) => i === index ? event.target.value : item))}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const next = [...list]
                    next.splice(index, 1)
                    setValue(next)
                  }}
                >
                  {availabilityLabels.exdatesRemove}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const next = [...list, formatDateTimeLocal(new Date(), editingRule?.timezone ?? timezone)]
                setValue(next)
              }}
            >
              {availabilityLabels.exdatesAdd}
            </Button>
          </div>
        )
      },
    },
  ], [availabilityLabels, editingRule?.timezone, repeatOptions, timezone])

  const availabilityInitialValues = React.useMemo<AvailabilityFormValues>(() => {
    if (editingRule) {
      const window = parseAvailabilityRuleWindow(editingRule)
      return {
        timezone: editingRule.timezone ?? timezone,
        startAt: formatDateTimeLocal(window.startAt, editingRule.timezone),
        endAt: formatDateTimeLocal(window.endAt, editingRule.timezone),
        repeat: window.repeat,
        exdates: (editingRule.exdates ?? []).map((value) =>
          value.length === 10 ? value : formatDateTimeLocal(new Date(value), editingRule.timezone)),
      }
    }
    const seed = slotSeed
    if (seed) {
      return {
        timezone,
        startAt: formatDateTimeLocal(seed.start, timezone),
        endAt: formatDateTimeLocal(seed.end, timezone),
        repeat: 'once',
        exdates: [],
      }
    }
    const now = new Date()
    return {
      timezone,
      startAt: formatDateTimeLocal(now, timezone),
      endAt: formatDateTimeLocal(new Date(now.getTime() + 60 * 60 * 1000), timezone),
      repeat: 'once',
      exdates: [],
    }
  }, [editingRule, slotSeed, timezone])

  const handleAvailabilitySubmit = React.useCallback(async (values: Record<string, unknown>) => {
    const zone = typeof values.timezone === 'string' && values.timezone.trim().length ? values.timezone.trim() : timezone
    const start = parseDateTimeLocal(String(values.startAt ?? ''), zone)
    const end = parseDateTimeLocal(String(values.endAt ?? ''), zone)
    if (!start || !end) {
      throw createCrudFormError(availabilityLabels.invalidDates)
    }
    if (start >= end) {
      throw createCrudFormError(availabilityLabels.invalidRange)
    }
    const repeat = (values.repeat as AvailabilityRepeat) ?? 'once'
    const rule = buildAvailabilityRrule(start, end, repeat, zone)
    const payload = {
      subjectType,
      subjectId,
      timezone: zone,
      kind: editingRule?.kind ?? mode,
      rrule: rule,
      exdates: normalizeExdatesInput(values.exdates, zone),
    }
    if (editingRule) {
      const headers = buildOptimisticLockHeader(editingRule.updatedAt ?? editingRule.updated_at ?? null)
      await withScopedApiRequestHeaders(headers, () => (
        updateCrud('planner/availability', { id: editingRule.id, ...payload }, {
          errorMessage: availabilityLabels.updateError,
        })
      ))
      flash(availabilityLabels.updatedFlash, 'success')
    } else {
      await createCrud('planner/availability', payload, {
        errorMessage: availabilityLabels.createError,
      })
      flash(availabilityLabels.createdFlash, 'success')
    }
    setDialogOpen(false)
    setEditingRule(null)
    setSlotSeed(null)
    await refreshAvailability()
  }, [availabilityLabels, editingRule, mode, refreshAvailability, subjectId, subjectType, timezone])

  const handleAvailabilityDelete = React.useCallback(async () => {
    if (!editingRule) return
    const headers = buildOptimisticLockHeader(editingRule.updatedAt ?? editingRule.updated_at ?? null)
    await withScopedApiRequestHeaders(headers, () => (
      deleteCrud('planner/availability', editingRule.id, {
        errorMessage: availabilityLabels.deleteError,
      })
    ))
    // Success/conflict UX is owned by the host CrudForm (it flashes delete success
    // and surfaces an optimistic-lock 409 on the conflict bar). Do NOT flash success
    // here: deleteCrud throws on a 409 so this line only ran on a real delete, but the
    // extra toast duplicated CrudForm's and read as a misleading success (#2409). The
    // side effects below still run only after a successful delete.
    setDialogOpen(false)
    setEditingRule(null)
    setSlotSeed(null)
    await refreshAvailability()
  }, [availabilityLabels, editingRule, refreshAvailability])

  const handleItemClick = React.useCallback((item: ScheduleItem) => {
    const rule = item.metadata?.rule as AvailabilityRule | undefined
    const editable = rule && ruleMap.get(rule.id)
    if (!editable) return
    setEditingRule(editable)
    setSlotSeed(null)
    setDialogOpen(true)
  }, [ruleMap])

  const handleSlotClick = React.useCallback((slot: ScheduleSlot) => {
    setSlotSeed(slot)
    setEditingRule(null)
    setDialogOpen(true)
  }, [])

  const openCreateDialog = React.useCallback(() => {
    setSlotSeed(null)
    setEditingRule(null)
    setDialogOpen(true)
  }, [])

  return (
    <>
      <div className="rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-foreground">
            {availabilityLabels.sectionTitle}
          </h2>
          <Button type="button" variant="outline" onClick={openCreateDialog} disabled={scheduleLoading || !!scheduleError}>
            <GanttChart className="mr-2 h-4 w-4" aria-hidden="true" />
            {availabilityLabels.addAction}
          </Button>
        </div>
        <div className="mt-4">
          {scheduleLoading ? (
            <LoadingMessage label={t(`${labelPrefix}.schedule.loading`, 'Loading schedule...')} />
          ) : scheduleError ? (
            <ErrorMessage label={scheduleError} />
          ) : (
            <ScheduleView
              items={scheduleItems}
              view={scheduleView}
              range={range}
              timezone={timezone}
              onRangeChange={setRange}
              onViewChange={setScheduleView}
              onTimezoneChange={setTimezone}
              onItemClick={handleItemClick}
              onSlotClick={handleSlotClick}
            />
          )}
        </div>
      </div>

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setDialogOpen(false)
            setEditingRule(null)
            setSlotSeed(null)
          }
        }}
      >
        <DialogContent
          ref={dialogRef}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              const form = dialogRef.current?.querySelector('form')
              if (form instanceof HTMLFormElement) form.requestSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {editingRule ? availabilityLabels.editTitle : availabilityLabels.createTitle}
            </DialogTitle>
          </DialogHeader>
          <CrudForm
            embedded
            fields={availabilityFields}
            initialValues={availabilityInitialValues}
            optimisticLockUpdatedAt={editingRule?.updatedAt ?? editingRule?.updated_at ?? null}
            submitLabel={editingRule ? availabilityLabels.submitSave : availabilityLabels.submitCreate}
            onSubmit={handleAvailabilitySubmit}
            onDelete={editingRule ? handleAvailabilityDelete : undefined}
            deleteVisible={Boolean(editingRule)}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
