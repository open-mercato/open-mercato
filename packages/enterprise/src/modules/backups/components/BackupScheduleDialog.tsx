'use client'

import * as React from 'react'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import type { BackupSchedulePreset } from '../data/validators'
import { buildCronFromPresetAndTime, formatUtcTimestamp, resolveScheduleTiming } from './format'
import type {
  BackupDestinationStatusDto,
  BackupScheduleDto,
  BackupSchedulesResponseDto,
} from './types'

const TIME_UTC_RE = /^([01]?\d|2[0-3]):[0-5]\d$/

export interface BackupScheduleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editingSchedule: BackupScheduleDto | null
  allSchedules: BackupScheduleDto[]
  destinations: BackupDestinationStatusDto[]
  defaultDestinationId: string | null
  globalConfigured: boolean
  onSaved: (updated: BackupSchedulesResponseDto) => void
  onConflictReload?: () => Promise<void>
}

function extractCronMinuteAndHours(cron: string): { minute: string; hours: string[] } | null {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minute, hourField] = parts
  if (!/^\d{1,2}$/.test(minute)) return null
  const hours = hourField.split(',').filter((h) => /^\d{1,2}$/.test(h))
  if (hours.length === 0) return null
  return {
    minute: String(Number(minute)),
    hours: hours.map((h) => String(Number(h))),
  }
}

function cronsMayOverlap(cronA: string, cronB: string): boolean {
  const trimmedA = cronA.trim()
  const trimmedB = cronB.trim()
  if (!trimmedA || !trimmedB) return false
  if (trimmedA === trimmedB) return true
  const parsedA = extractCronMinuteAndHours(trimmedA)
  const parsedB = extractCronMinuteAndHours(trimmedB)
  if (!parsedA || !parsedB) return false
  if (parsedA.minute !== parsedB.minute) return false
  return parsedA.hours.some((h) => parsedB.hours.includes(h))
}

function serializeScheduleForPut(schedule: BackupScheduleDto) {
  return {
    id: schedule.id,
    ...(schedule.destinationId ? { destinationId: schedule.destinationId } : {}),
    label: schedule.label ?? null,
    enabled: schedule.enabled,
    preset: schedule.preset,
    cron: schedule.cron,
    timezone: schedule.timezone,
    verifyAfter: schedule.verifyAfter,
  }
}

export function BackupScheduleDialog({
  open,
  onOpenChange,
  editingSchedule,
  allSchedules,
  destinations,
  defaultDestinationId,
  globalConfigured,
  onSaved,
  onConflictReload,
}: BackupScheduleDialogProps) {
  const t = useT()
  const locale = useLocale()

  const fallbackDestId = React.useMemo(() => {
    const firstConfigured = destinations.find((d) => d.configured)?.id
    return defaultDestinationId ?? firstConfigured ?? destinations[0]?.id ?? 'default'
  }, [defaultDestinationId, destinations])

  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'backups:schedules' })
  const [destinationId, setDestinationId] = React.useState(fallbackDestId)
  const [label, setLabel] = React.useState('')
  const [enabled, setEnabled] = React.useState(true)
  const [preset, setPreset] = React.useState<BackupSchedulePreset>('daily')
  const [timeUtc, setTimeUtc] = React.useState('02:00')
  const [customCron, setCustomCron] = React.useState('0 2 * * *')
  const [verifyAfter, setVerifyAfter] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [fieldError, setFieldError] = React.useState<{ timeUtc?: string; customCron?: string }>({})
  const wasOpenRef = React.useRef(false)
  const lastEditingIdRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      lastEditingIdRef.current = null
      return
    }
    const nextEditingId = editingSchedule?.id ?? null
    if (wasOpenRef.current && lastEditingIdRef.current === nextEditingId) {
      return
    }
    wasOpenRef.current = true
    lastEditingIdRef.current = nextEditingId
    setFormError(null)
    setFieldError({})
    if (editingSchedule) {
      const timing = resolveScheduleTiming(editingSchedule.preset, editingSchedule.cron)
      setDestinationId(editingSchedule.destinationId ?? fallbackDestId)
      setLabel(editingSchedule.label ?? '')
      setEnabled(editingSchedule.enabled)
      setPreset(timing.preset)
      setTimeUtc(timing.timeUtc)
      setCustomCron(timing.customCron)
      setVerifyAfter(editingSchedule.verifyAfter)
    } else {
      const targetDest = destinations.find((d) => d.id === fallbackDestId)
      setDestinationId(fallbackDestId)
      setLabel('')
      setEnabled(Boolean(globalConfigured && targetDest?.configured))
      setPreset('daily')
      setTimeUtc('02:00')
      setCustomCron('0 2 * * *')
      setVerifyAfter(false)
    }
  }, [destinations, editingSchedule, fallbackDestId, globalConfigured, open])

  const selectedDestination = React.useMemo(
    () => destinations.find((d) => d.id === destinationId) ?? null,
    [destinationId, destinations],
  )
  const isSelectedOrphan = !selectedDestination && Boolean(destinationId)
  const canEnableSelected = Boolean(globalConfigured && selectedDestination?.configured)

  React.useEffect(() => {
    if (!canEnableSelected && enabled) {
      setEnabled(false)
    }
  }, [canEnableSelected, enabled])

  const effectiveCron = React.useMemo(
    () => buildCronFromPresetAndTime(preset, timeUtc, customCron),
    [customCron, preset, timeUtc],
  )

  const overlappingSchedules = React.useMemo(() => {
    if (!enabled) return []
    return allSchedules.filter(
      (s) =>
        s.id !== editingSchedule?.id &&
        s.enabled &&
        cronsMayOverlap(s.cron, effectiveCron),
    )
  }, [allSchedules, editingSchedule?.id, effectiveCron, enabled])

  const nextRunText =
    editingSchedule?.nextRunAt &&
    editingSchedule.enabled &&
    enabled &&
    effectiveCron === editingSchedule.cron
      ? formatUtcTimestamp(editingSchedule.nextRunAt, locale)
      : t('backups.ui.schedule.previewOnSave', 'Calculated on save')

  const handleSubmit = React.useCallback(async () => {
    if (submitting) return
    setFormError(null)
    setFieldError({})

    if (preset !== 'custom' && !TIME_UTC_RE.test(timeUtc.trim())) {
      setFieldError({
        timeUtc: t('backups.ui.schedule.invalidTime', 'Enter time in HH:MM (24-hour UTC) format.'),
      })
      return
    }
    if (preset === 'custom' && customCron.trim().length === 0) {
      setFieldError({
        customCron: t('backups.errors.invalid_cron', 'Invalid cron expression.'),
      })
      return
    }

    const trimmedLabel = label.trim()
    const nextItem = {
      ...(editingSchedule?.id ? { id: editingSchedule.id } : {}),
      destinationId,
      label: trimmedLabel.length > 0 ? trimmedLabel : null,
      enabled: canEnableSelected ? enabled : false,
      preset,
      cron: effectiveCron,
      timezone: 'UTC' as const,
      verifyAfter,
    }

    const updatedSchedules = editingSchedule
      ? allSchedules.map((item) =>
          item.id === editingSchedule.id ? nextItem : serializeScheduleForPut(item),
        )
      : [...allSchedules.map(serializeScheduleForPut), nextItem]

    const expectedVersions = allSchedules.map(({ id, updatedAt }) => ({ id, updatedAt }))
    const expectedHeaderVersion =
      editingSchedule?.updatedAt ??
      allSchedules[0]?.updatedAt ??
      OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION

    setSubmitting(true)
    try {
      const res = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(expectedHeaderVersion),
            () =>
              apiCall<BackupSchedulesResponseDto & { error?: string; code?: string }>(
                '/api/backups/schedules',
                {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    expectedVersions,
                    schedules: updatedSchedules,
                  }),
                },
              ),
          ),
        context: {
          retryLastMutation,
          resourceKind: 'backups.schedule',
          resourceId: editingSchedule?.id ?? 'new',
        },
      })

      if (!res.ok || !res.result) {
        const body = res.result
        if (res.status === 409 || body?.code === OPTIMISTIC_LOCK_CONFLICT_CODE) {
          try {
            await raiseCrudError(res.response)
          } catch (conflictError) {
            const handled = surfaceRecordConflict(conflictError, t, {
              onRefresh: onConflictReload ? () => void onConflictReload() : undefined,
            })
            if (!handled) {
              flash(
                body?.error ??
                  t(
                    'backups.ui.schedules.conflict',
                    'Schedules were modified by another session. Reloaded latest schedules.',
                  ),
                'warning',
              )
            }
            if (onConflictReload) await onConflictReload()
            onOpenChange(false)
            return
          }
        }

        const message =
          body?.error ?? t('backups.ui.schedule.saveFailed', 'Failed to save backup schedule.')
        if (body?.code === 'invalid_cron' || body?.code === 'cron_interval_too_short') {
          setFieldError({ customCron: message })
        }
        setFormError(message)
        return
      }

      flash(t('backups.ui.schedule.saved', 'Backup schedule saved.'), 'success')
      onSaved(res.result)
      onOpenChange(false)
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : t('backups.ui.schedule.saveFailed', 'Failed to save backup schedule.')
      setFormError(message)
    } finally {
      setSubmitting(false)
    }
  }, [
    allSchedules,
    canEnableSelected,
    customCron,
    destinationId,
    editingSchedule,
    effectiveCron,
    enabled,
    label,
    onConflictReload,
    onOpenChange,
    onSaved,
    preset,
    retryLastMutation,
    runMutation,
    submitting,
    t,
    timeUtc,
    verifyAfter,
  ])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-testid="backups-schedule-dialog">
        <DialogHeader>
          <DialogTitle>
            {editingSchedule
              ? t('backups.ui.scheduleDialog.editTitle', 'Edit backup schedule')
              : t('backups.ui.scheduleDialog.addTitle', 'Add backup schedule')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'backups.ui.scheduleDialog.description',
              'Bind an independent UTC cron schedule to a configured backup storage destination.',
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          {formError ? (
            <Alert status="error" style="lighter" size="sm">
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-2">
            <Label htmlFor="backup-schedule-destination">
              {t('backups.ui.scheduleDialog.destinationLabel', 'Storage destination')}
            </Label>
            <Select
              value={destinationId}
              onValueChange={(value) => setDestinationId(value)}
              disabled={submitting}
            >
              <SelectTrigger
                id="backup-schedule-destination"
                data-testid="backups-schedule-destination-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {isSelectedOrphan ? (
                  <SelectItem
                    value={destinationId}
                    data-testid={`backups-schedule-destination-option-${destinationId}`}
                  >
                    {t(
                      'backups.ui.scheduleDialog.orphanedOption',
                      '{destinationId} (removed from environment)',
                      { destinationId },
                    )}
                  </SelectItem>
                ) : null}
                {destinations.map((dest) => {
                  const suffix = dest.providerId ? `${dest.id} — ${dest.providerId}` : dest.id
                  const stateSuffix = dest.configured
                    ? ''
                    : ` (${t('backups.ui.destination.incomplete', 'Setup incomplete')})`
                  return (
                    <SelectItem
                      key={dest.id}
                      value={dest.id}
                      data-testid={`backups-schedule-destination-option-${dest.id}`}
                    >
                      {`${dest.label} — ${suffix}${stateSuffix}`}
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
            {selectedDestination ? (
              <span className="text-xs text-muted-foreground">
                {t(
                  'backups.ui.scheduleDialog.retentionHint',
                  'Retention window for this destination: {days} days (env-configured)',
                  { days: selectedDestination.retentionDays },
                )}
              </span>
            ) : isSelectedOrphan ? (
              <span className="text-xs text-status-warning-text">
                {t(
                  'backups.ui.scheduleDialog.orphanedHint',
                  'This destination is no longer declared in OM_BACKUP_DESTINATIONS. Reassign it or delete the schedule.',
                )}
              </span>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="backup-schedule-label">
              {t('backups.ui.scheduleDialog.nameLabel', 'Schedule name (optional)')}
            </Label>
            <Input
              id="backup-schedule-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              maxLength={80}
              placeholder={t(
                'backups.ui.scheduleDialog.namePlaceholder',
                'e.g. Nightly offsite SSH',
              )}
              disabled={submitting}
              data-testid="backups-schedule-label-input"
            />
          </div>

          <div className="flex items-start gap-2">
            <Checkbox
              id="backup-schedule-enabled"
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked === true)}
              disabled={submitting || !canEnableSelected}
              data-testid="backups-schedule-enabled-checkbox"
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor="backup-schedule-enabled">
                {t('backups.ui.scheduleDialog.enabledLabel', 'Schedule enabled')}
              </Label>
              {!canEnableSelected ? (
                <span className="text-xs text-muted-foreground">
                  {t(
                    'backups.ui.schedule.disabledUnconfigured',
                    'Configure age recipients and a backup target before enabling schedules.',
                  )}
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor="backup-schedule-preset">
                {t('backups.ui.schedule.frequency', 'Frequency')}
              </Label>
              <Select
                value={preset}
                onValueChange={(value) => setPreset(value as BackupSchedulePreset)}
                disabled={submitting}
              >
                <SelectTrigger
                  id="backup-schedule-preset"
                  data-testid="backups-schedule-preset-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="daily" data-testid="backups-schedule-preset-option-daily">
                    {t('backups.ui.schedule.preset.daily', 'Daily')}
                  </SelectItem>
                  <SelectItem value="twice_daily" data-testid="backups-schedule-preset-option-twice_daily">
                    {t('backups.ui.schedule.preset.twiceDaily', 'Every 12 hours')}
                  </SelectItem>
                  <SelectItem value="weekly" data-testid="backups-schedule-preset-option-weekly">
                    {t('backups.ui.schedule.preset.weekly', 'Weekly (Sunday)')}
                  </SelectItem>
                  <SelectItem value="custom" data-testid="backups-schedule-preset-option-custom">
                    {t('backups.ui.schedule.preset.custom', 'Custom cron')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {preset !== 'custom' ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="backup-schedule-time">
                  {t('backups.ui.schedule.timeUtc', 'Time (instance time zone, UTC)')}
                </Label>
                <Input
                  id="backup-schedule-time"
                  value={timeUtc}
                  onChange={(event) => setTimeUtc(event.target.value)}
                  placeholder="02:00"
                  disabled={submitting}
                  aria-invalid={Boolean(fieldError.timeUtc)}
                  data-testid="backups-schedule-time-input"
                />
                {fieldError.timeUtc ? (
                  <span className="text-xs text-status-error-text">{fieldError.timeUtc}</span>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Label htmlFor="backup-schedule-cron">
                  {t(
                    'backups.ui.schedule.customCron',
                    'Cron expression (UTC, minimum 1 h interval)',
                  )}
                </Label>
                <Input
                  id="backup-schedule-cron"
                  value={customCron}
                  onChange={(event) => setCustomCron(event.target.value)}
                  placeholder="0 2 * * *"
                  disabled={submitting}
                  aria-invalid={Boolean(fieldError.customCron)}
                  data-testid="backups-schedule-cron-input"
                />
                {fieldError.customCron ? (
                  <span className="text-xs text-status-error-text">{fieldError.customCron}</span>
                ) : null}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id="backup-schedule-verify"
              checked={verifyAfter}
              onCheckedChange={(checked) => setVerifyAfter(checked === true)}
              disabled={submitting}
              data-testid="backups-schedule-verify-checkbox"
            />
            <Label htmlFor="backup-schedule-verify">
              {t('backups.ui.schedule.verifyAfter', 'Verify each backup after it completes')}
            </Label>
          </div>

          <div
            className="flex flex-col gap-1 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
            data-testid="backups-schedule-dialog-preview"
          >
            <div>
              {t(
                'backups.ui.scheduleDialog.nextRunPreview',
                'Next run: {nextRun} — cron {cron}',
                {
                  nextRun: nextRunText,
                  cron: effectiveCron,
                },
              )}
            </div>
            <div>
              {t(
                'backups.ui.scheduleDialog.minIntervalNote',
                'Minimum interval: 1 hour (UTC). Overlapping schedules serialize automatically in FIFO order.',
              )}
            </div>
          </div>

          {overlappingSchedules.length > 0 ? (
            <Alert
              status="information"
              style="lighter"
              size="sm"
              data-testid="backups-schedule-fifo-note"
            >
              <AlertDescription>
                {t(
                  'backups.ui.scheduleDialog.overlapNote',
                  '{count} other enabled schedule(s) fire at the same UTC time. Runs queue and execute sequentially in FIFO order without failing.',
                  { count: overlappingSchedules.length },
                )}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            {t('backups.ui.common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting}
            data-testid="backups-schedule-dialog-save"
          >
            {submitting
              ? t('backups.ui.scheduleDialog.saving', 'Saving…')
              : t('backups.ui.schedule.save', 'Save schedule')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
