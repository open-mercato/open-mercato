'use client'

import * as React from 'react'
import { AlertTriangle, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { TabEmptyState } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { MAX_BACKUP_SCHEDULES, type BackupSchedulePreset } from '../data/validators'
import { BackupScheduleDialog } from './BackupScheduleDialog'
import { formatUtcTimestamp } from './format'
import type {
  BackupDestinationStatusDto,
  BackupScheduleDto,
  BackupSchedulesResponseDto,
} from './types'

export interface BackupSchedulesPanelProps {
  configured: boolean
  schedulerAvailable: boolean
  schedules: BackupScheduleDto[]
  destinations: BackupDestinationStatusDto[]
  defaultDestinationId: string | null
  canEdit: boolean
  onSaved: (updated: BackupSchedulesResponseDto) => void
  onConflictReload?: () => Promise<void>
}

function renderPresetLabel(
  preset: BackupSchedulePreset,
  t: ReturnType<typeof useT>,
): string {
  switch (preset) {
    case 'daily':
      return t('backups.ui.schedule.preset.daily', 'Daily')
    case 'twice_daily':
      return t('backups.ui.schedule.preset.twiceDaily', 'Every 12 hours')
    case 'weekly':
      return t('backups.ui.schedule.preset.weekly', 'Weekly (Sunday)')
    case 'custom':
    default:
      return t('backups.ui.schedule.preset.custom', 'Custom cron')
  }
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

export function BackupSchedulesPanel({
  configured,
  schedulerAvailable,
  schedules,
  destinations,
  defaultDestinationId,
  canEdit,
  onSaved,
  onConflictReload,
}: BackupSchedulesPanelProps) {
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'backups:schedules' })
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [editingSchedule, setEditingSchedule] = React.useState<BackupScheduleDto | null>(null)
  const [busyScheduleId, setBusyScheduleId] = React.useState<string | null>(null)

  const handleOpenAdd = React.useCallback(() => {
    setEditingSchedule(null)
    setDialogOpen(true)
  }, [])

  const handleOpenEdit = React.useCallback((schedule: BackupScheduleDto) => {
    setEditingSchedule(schedule)
    setDialogOpen(true)
  }, [])

  const saveScheduleList = React.useCallback(
    async (
      nextSchedules: ReturnType<typeof serializeScheduleForPut>[],
      targetSchedule: BackupScheduleDto,
      successMessage: string,
    ) => {
      setBusyScheduleId(targetSchedule.id)
      try {
        const expectedVersions = schedules.map(({ id, updatedAt }) => ({ id, updatedAt }))
        const res = await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(
              buildOptimisticLockHeader(targetSchedule.updatedAt),
              () =>
                apiCall<BackupSchedulesResponseDto & { error?: string; code?: string }>(
                  '/api/backups/schedules',
                  {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      expectedVersions,
                      schedules: nextSchedules,
                    }),
                  },
                ),
            ),
          context: {
            retryLastMutation,
            resourceKind: 'backups.schedule',
            resourceId: targetSchedule.id,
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
              return
            }
          }
          flash(
            body?.error ?? t('backups.ui.schedule.saveFailed', 'Failed to save backup schedule.'),
            'error',
          )
          return
        }

        flash(successMessage, 'success')
        onSaved(res.result)
      } catch (error) {
        flash(
          error instanceof Error && error.message
            ? error.message
            : t('backups.ui.schedule.saveFailed', 'Failed to save backup schedule.'),
          'error',
        )
      } finally {
        setBusyScheduleId(null)
      }
    },
    [onConflictReload, onSaved, retryLastMutation, runMutation, schedules, t],
  )

  const handleToggleEnabled = React.useCallback(
    async (schedule: BackupScheduleDto, nextEnabled: boolean) => {
      const updated = schedules.map((item) =>
        item.id === schedule.id
          ? { ...serializeScheduleForPut(item), enabled: nextEnabled }
          : serializeScheduleForPut(item),
      )
      await saveScheduleList(
        updated,
        schedule,
        nextEnabled
          ? t('backups.ui.schedules.enabledFlash', 'Backup schedule enabled.')
          : t('backups.ui.schedules.pausedFlash', 'Backup schedule paused.'),
      )
    },
    [saveScheduleList, schedules, t],
  )

  const handleDeleteSchedule = React.useCallback(
    async (schedule: BackupScheduleDto) => {
      const ok = await confirm({
        title: t('backups.ui.schedules.deleteDialog.title', 'Delete backup schedule?'),
        text: t(
          'backups.ui.schedules.deleteDialog.text',
          'This removes the scheduled job. Existing backup archives are not deleted.',
        ),
        confirmText: t('backups.ui.schedules.deleteDialog.confirm', 'Delete schedule'),
        variant: 'destructive',
      })
      if (!ok) return

      const remaining = schedules
        .filter((item) => item.id !== schedule.id)
        .map(serializeScheduleForPut)
      await saveScheduleList(
        remaining,
        schedule,
        t('backups.ui.schedules.deletedFlash', 'Backup schedule deleted.'),
      )
    },
    [confirm, saveScheduleList, schedules, t],
  )

  const canAddSchedule =
    schedulerAvailable &&
    canEdit &&
    destinations.length > 0 &&
    schedules.length < MAX_BACKUP_SCHEDULES

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
      data-testid="backups-schedules-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {t('backups.ui.schedules.title', 'Schedules')}
          </h2>
          <StatusBadge variant="neutral">
            {t('backups.ui.schedules.count', '{enabled} / {total} active', {
              enabled: schedules.filter((s) => s.enabled).length,
              total: schedules.length,
            })}
          </StatusBadge>
        </div>

        {schedulerAvailable && canEdit ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleOpenAdd}
            disabled={!canAddSchedule}
            data-testid="backups-add-schedule-button"
          >
            <Plus className="size-4" aria-hidden />
            {t('backups.ui.schedules.addButton', 'Add schedule')}
          </Button>
        ) : null}
      </div>

      {!schedulerAvailable ? (
        <Alert status="warning" style="lighter" data-testid="backups-scheduler-unavailable">
          <AlertDescription>
            {t(
              'backups.ui.schedule.unavailable',
              'Scheduler unavailable. Enable the scheduler module to run scheduled backups; manual "Back up now" still works.',
            )}
          </AlertDescription>
        </Alert>
      ) : schedules.length === 0 ? (
        <TabEmptyState
          title={t('backups.ui.schedules.emptyTitle', 'No backup schedules yet')}
          description={t(
            'backups.ui.schedules.emptyDescription',
            'Create independent UTC schedules per storage destination.',
          )}
          action={
            canAddSchedule
              ? {
                  label: t('backups.ui.schedules.addButton', 'Add schedule'),
                  onClick: handleOpenAdd,
                }
              : undefined
          }
          className="flex-1"
        />
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {schedules.map((schedule) => {
            const isBusy = busyScheduleId === schedule.id
            const isOrphan = Boolean(schedule.destinationMissing)
            const isDestIncomplete = !isOrphan && schedule.destinationConfigured === false
            const toggleDisabled =
              !canEdit ||
              isBusy ||
              (!schedule.enabled && (!configured || isOrphan || isDestIncomplete))
            const destDisplay =
              schedule.destinationLabel ??
              schedule.destinationId ??
              defaultDestinationId ??
              'default'
            const presetLabel = renderPresetLabel(schedule.preset, t)

            return (
              <div
                key={schedule.id}
                data-testid={`backups-schedule-row-${schedule.id}`}
                className="flex flex-wrap items-center justify-between gap-3 p-3"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-1 text-xs font-medium text-foreground">
                      {destDisplay}
                    </span>
                    {schedule.label ? (
                      <span className="truncate text-sm font-medium text-foreground">
                        {schedule.label}
                      </span>
                    ) : null}
                    {schedule.verifyAfter ? (
                      <StatusBadge variant="info" appearance="light">
                        <ShieldCheck className="size-3" aria-hidden />
                        {t('backups.ui.schedules.verifyBadge', 'Verify')}
                      </StatusBadge>
                    ) : null}
                    {isOrphan ? (
                      <span data-testid={`backups-schedule-orphan-${schedule.id}`}>
                        <StatusBadge variant="warning" dot>
                          <AlertTriangle className="size-3" aria-hidden />
                          {t('backups.ui.schedules.orphanBadge', 'Destination removed')}
                        </StatusBadge>
                      </span>
                    ) : isDestIncomplete ? (
                      <StatusBadge variant="warning" dot>
                        {t('backups.ui.destination.incomplete', 'Setup incomplete')}
                      </StatusBadge>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{presetLabel}</span>
                    <span>—</span>
                    <code className="font-mono text-foreground">{schedule.cron}</code>
                    <span>—</span>
                    <span>
                      {schedule.enabled && schedule.nextRunAt
                        ? t('backups.ui.schedules.nextRun', 'Next run {nextRun}', {
                            nextRun: formatUtcTimestamp(schedule.nextRunAt, locale),
                          })
                        : schedule.enabled
                          ? t('backups.ui.schedule.previewOnSave', 'Calculated on save')
                          : t('backups.ui.schedules.paused', 'Paused')}
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    checked={schedule.enabled}
                    disabled={toggleDisabled}
                    onCheckedChange={(checked) => void handleToggleEnabled(schedule, checked)}
                    aria-label={t(
                      'backups.ui.schedules.toggleAria',
                      'Toggle schedule for {destination}',
                      { destination: destDisplay },
                    )}
                    data-testid={`backups-schedule-toggle-${schedule.id}`}
                  />

                  {canEdit ? (
                    <>
                      <IconButton
                        type="button"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => handleOpenEdit(schedule)}
                        aria-label={t('backups.ui.schedules.editAria', 'Edit schedule')}
                        data-testid={`backups-schedule-edit-${schedule.id}`}
                      >
                        <Pencil className="size-4" aria-hidden />
                      </IconButton>
                      <IconButton
                        type="button"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => void handleDeleteSchedule(schedule)}
                        aria-label={t('backups.ui.schedules.deleteAria', 'Delete schedule')}
                        data-testid={`backups-schedule-delete-${schedule.id}`}
                      >
                        <Trash2 className="size-4 text-destructive" aria-hidden />
                      </IconButton>
                    </>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <BackupScheduleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        editingSchedule={editingSchedule}
        allSchedules={schedules}
        destinations={destinations}
        defaultDestinationId={defaultDestinationId}
        globalConfigured={configured}
        onSaved={onSaved}
        onConflictReload={onConflictReload}
      />

      {ConfirmDialogElement}
    </section>
  )
}
