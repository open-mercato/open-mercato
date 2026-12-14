'use client'

import * as React from 'react'
import { z } from 'zod'
import {
  isNotYetSavedVersion,
  OPTIMISTIC_LOCK_CONFLICT_CODE,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError, raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import type { BackupSchedulePreset } from '../data/validators'
import { buildCronFromPresetAndTime, extractTimeFromCron, formatUtcTimestamp } from './format'
import type { BackupScheduleDto, BackupSchedulesResponseDto } from './types'

interface BackupScheduleCardProps {
  configured: boolean
  schedulerAvailable: boolean
  schedule: BackupScheduleDto | null
  extraSchedules?: BackupScheduleDto[]
  canEdit: boolean
  onSaved: (updated: BackupSchedulesResponseDto) => void
}

type ScheduleFormValues = {
  enabled: boolean
  preset: BackupSchedulePreset
  timeUtc: string
  customCron: string
  verifyAfter: boolean
  updatedAt?: string
}

const TIME_UTC_RE = /^([01]?\d|2[0-3]):[0-5]\d$/

const scheduleFormSchema = z
  .object({
    enabled: z.boolean(),
    preset: z.enum(['daily', 'twice_daily', 'weekly', 'custom']),
    timeUtc: z.string(),
    customCron: z.string(),
    verifyAfter: z.boolean(),
  })
  .superRefine((values, ctx) => {
    if (values.preset !== 'custom' && !TIME_UTC_RE.test(values.timeUtc.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeUtc'],
        message: 'backups.ui.schedule.invalidTime',
      })
    }
    if (values.preset === 'custom' && values.customCron.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customCron'],
        message: 'backups.errors.invalid_cron',
      })
    }
  })

export function BackupScheduleCard({
  configured,
  schedulerAvailable,
  schedule: loadedSchedule,
  extraSchedules: loadedExtraSchedules,
  canEdit,
  onSaved,
}: BackupScheduleCardProps) {
  const t = useT()
  const locale = useLocale()
  const incomingSchedules = React.useMemo(
    () => ({ schedule: loadedSchedule, extraSchedules: loadedExtraSchedules ?? [] }),
    [loadedSchedule, loadedExtraSchedules],
  )
  const [{ schedule, extraSchedules }, setFormSchedules] = React.useState(incomingSchedules)
  const [dirty, setDirty] = React.useState(false)

  React.useEffect(() => {
    if (!dirty) setFormSchedules(incomingSchedules)
  }, [dirty, incomingSchedules])

  const initialValues = React.useMemo<ScheduleFormValues>(() => {
    const cron = schedule?.cron ?? '0 2 * * *'
    const preset: BackupSchedulePreset = schedule?.preset ?? 'daily'
    return {
      enabled: Boolean(schedule?.enabled),
      preset,
      timeUtc: extractTimeFromCron(cron),
      customCron: cron,
      verifyAfter: Boolean(schedule?.verifyAfter),
      updatedAt: schedule?.updatedAt,
    }
  }, [schedule])

  const fields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'enabled',
        type: 'checkbox',
        label: t('backups.ui.schedule.enabled', 'Scheduled backups enabled'),
        disabled: !configured || !canEdit,
        description: !configured
          ? t(
              'backups.ui.schedule.disabledUnconfigured',
              'Configure age recipients and a backup target before enabling schedules.',
            )
          : undefined,
      },
      {
        id: 'preset',
        type: 'select',
        label: t('backups.ui.schedule.frequency', 'Frequency'),
        disabled: !canEdit,
        options: [
          { value: 'daily', label: t('backups.ui.schedule.preset.daily', 'Daily') },
          { value: 'twice_daily', label: t('backups.ui.schedule.preset.twiceDaily', 'Every 12 hours') },
          { value: 'weekly', label: t('backups.ui.schedule.preset.weekly', 'Weekly (Sunday)') },
          { value: 'custom', label: t('backups.ui.schedule.preset.custom', 'Custom cron') },
        ],
      },
      {
        id: 'timeUtc',
        type: 'text',
        label: t('backups.ui.schedule.timeUtc', 'Time (instance time zone, UTC)'),
        placeholder: '02:00',
        disabled: !canEdit,
        visibleWhen: { field: 'preset', operator: 'neq', value: 'custom' },
      },
      {
        id: 'customCron',
        type: 'text',
        label: t('backups.ui.schedule.customCron', 'Cron expression (UTC, minimum 1 h interval)'),
        placeholder: '0 2 * * *',
        disabled: !canEdit,
        visibleWhen: { field: 'preset', equals: 'custom' },
      },
      {
        id: 'verifyAfter',
        type: 'checkbox',
        label: t('backups.ui.schedule.verifyAfter', 'Verify each backup after it completes'),
        disabled: !canEdit,
      },
      {
        id: 'preview',
        type: 'custom',
        label: '',
        component: ({ values }) => {
          const formPreset = (values?.preset as BackupSchedulePreset | undefined) ?? initialValues.preset
          const formTime = typeof values?.timeUtc === 'string' ? values.timeUtc : initialValues.timeUtc
          const formCustom = typeof values?.customCron === 'string' ? values.customCron : initialValues.customCron
          const effectiveCron = buildCronFromPresetAndTime(formPreset, formTime, formCustom)
          const nextRunText =
            schedule?.nextRunAt && effectiveCron === schedule.cron
              ? formatUtcTimestamp(schedule.nextRunAt, locale)
              : t('backups.ui.schedule.previewOnSave', 'Calculated on save')

          return (
            <div
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="backups-schedule-preview"
            >
              {t('backups.ui.schedule.nextRunPreview', 'Next run: {nextRun} · cron {cron}', {
                nextRun: nextRunText,
                cron: effectiveCron,
              })}
            </div>
          )
        },
      },
    ],
    [canEdit, configured, initialValues.customCron, initialValues.preset, initialValues.timeUtc, locale, schedule, t],
  )

  const expectedVersions = React.useMemo(
    () => (schedule ? [schedule, ...extraSchedules] : extraSchedules).map(({ id, updatedAt }) => ({ id, updatedAt })),
    [schedule, extraSchedules],
  )
  const scheduleVersionKey = JSON.stringify(expectedVersions)

  const handleSubmit = React.useCallback(
    async (values: ScheduleFormValues) => {
      const cron = buildCronFromPresetAndTime(values.preset, values.timeUtc, values.customCron)
      const preservedExtra = extraSchedules.map((extra) => ({
        id: extra.id,
        ...(extra.destinationId ? { destinationId: extra.destinationId } : {}),
        ...(extra.label !== undefined ? { label: extra.label } : {}),
        enabled: extra.enabled,
        preset: extra.preset,
        cron: extra.cron,
        timezone: extra.timezone,
        verifyAfter: extra.verifyAfter,
      }))
      const res = await apiCall<
        BackupSchedulesResponseDto & { error?: string; code?: string; fieldErrors?: Record<string, string[]> }
      >('/api/backups/schedules', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedVersions,
          schedules: [
            {
              ...(schedule?.id ? { id: schedule.id } : {}),
              ...(schedule?.destinationId ? { destinationId: schedule.destinationId } : {}),
              ...(schedule?.label !== undefined ? { label: schedule.label } : {}),
              enabled: Boolean(values.enabled),
              preset: values.preset,
              cron,
              timezone: 'UTC',
              verifyAfter: Boolean(values.verifyAfter),
            },
            ...preservedExtra,
          ],
        }),
      })

      if (!res.ok || !res.result) {
        const body = res.result
        if (body?.code === OPTIMISTIC_LOCK_CONFLICT_CODE) await raiseCrudError(res.response)
        const message =
          body?.error ?? t('backups.ui.schedule.saveFailed', 'Failed to save backup schedule.')
        const fieldErrors: Record<string, string> = {}
        if (body?.code === 'invalid_cron' || body?.code === 'cron_interval_too_short') {
          fieldErrors.customCron = message
        }
        throw createCrudFormError(message, Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined)
      }

      flash(t('backups.ui.schedule.saved', 'Backup schedule saved.'), 'success')
      onSaved(res.result)
      setDirty(false)
    },
    [expectedVersions, extraSchedules, onSaved, schedule?.destinationId, schedule?.id, schedule?.label, t],
  )

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5"
      data-testid="backups-schedule-card"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-foreground">
          {t('backups.ui.schedule.title', 'Schedule')}
        </h2>
      </div>

      {!schedulerAvailable ? (
        <Alert data-testid="backups-scheduler-unavailable">
          <AlertDescription>
            {t(
              'backups.ui.schedule.unavailable',
              'Scheduler unavailable. Enable the scheduler module to run scheduled backups; manual "Back up now" still works.',
            )}
          </AlertDescription>
        </Alert>
      ) : (
        <CrudForm<ScheduleFormValues>
          key={scheduleVersionKey}
          schema={scheduleFormSchema}
          fields={fields}
          initialValues={initialValues}
          resourceId={isNotYetSavedVersion(schedule?.updatedAt) ? undefined : schedule?.id}
          onSubmit={handleSubmit}
          submitLabel={t('backups.ui.schedule.save', 'Save schedule')}
          embedded
          trackDirtyWhenEmbedded
          onDirtyChange={setDirty}
          disableInitialFocus
          hideFooterActions={!canEdit}
        />
      )}
    </section>
  )
}
