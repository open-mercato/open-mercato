'use client'

import * as React from 'react'
import { Check } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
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
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { formatDuration, formatHoursAgo } from './format'
import type { BackupDestinationStatusDto } from './types'

export interface BackupRunNowConfirmOptions {
  label?: string
  destinationIds?: string[]
}

export interface BackupRunNowDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  expectedDurationMs: number | null
  submitting: boolean
  destinations?: BackupDestinationStatusDto[]
  initialDestinationIds?: string[]
  multiDestination?: boolean
  globalConfigured?: boolean
  onConfirm: (options: BackupRunNowConfirmOptions) => Promise<void>
}

function getDestinationDisabledReason(
  destination: BackupDestinationStatusDto,
  globalConfigured: boolean,
  t: ReturnType<typeof useT>,
): string | null {
  if (!globalConfigured || !destination.configured) {
    return t('backups.ui.runNowDialog.disabledIncomplete', 'Setup incomplete')
  }
  if (destination.activeRunId) {
    return t('backups.ui.runNowDialog.disabledRunning', 'Backup currently running')
  }
  if (destination.pendingRunId) {
    return t('backups.ui.runNowDialog.disabledQueued', 'Backup already queued')
  }
  return null
}

export function BackupRunNowDialog({
  open,
  onOpenChange,
  expectedDurationMs,
  submitting,
  destinations = [],
  initialDestinationIds,
  multiDestination = false,
  globalConfigured = true,
  onConfirm,
}: BackupRunNowDialogProps) {
  const t = useT()
  const locale = useLocale()
  const [label, setLabel] = React.useState('')
  const [selectedIds, setSelectedIds] = React.useState<string[]>([])

  const showDestinationPicker = multiDestination || destinations.length > 1

  const selectableDestinations = React.useMemo(
    () =>
      destinations.filter(
        (d) => globalConfigured && d.configured && !d.activeRunId && !d.pendingRunId,
      ),
    [destinations, globalConfigured],
  )

  const wasOpenRef = React.useRef(false)

  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      setLabel('')
      setSelectedIds([])
      return
    }
    const selectableIdSet = new Set(selectableDestinations.map((d) => d.id))
    if (wasOpenRef.current) {
      // Preserve in-progress user selections across background status polls; only drop newly unselectable destinations.
      setSelectedIds((prev) => {
        const filtered = prev.filter((id) => selectableIdSet.has(id))
        return filtered.length === prev.length ? prev : filtered
      })
      return
    }
    wasOpenRef.current = true
    if (initialDestinationIds && initialDestinationIds.length > 0) {
      const valid = initialDestinationIds.filter((id) => selectableIdSet.has(id))
      if (valid.length > 0) {
        setSelectedIds(valid)
        return
      }
    }
    if (selectableDestinations.length === 1) {
      setSelectedIds([selectableDestinations[0].id])
      return
    }
    const defaultSelectable = selectableDestinations.find((d) => d.isDefault)
    if (defaultSelectable) {
      setSelectedIds([defaultSelectable.id])
    } else if (selectableDestinations.length > 0) {
      setSelectedIds([selectableDestinations[0].id])
    } else {
      setSelectedIds([])
    }
  }, [initialDestinationIds, open, selectableDestinations])

  const toggleDestination = React.useCallback((destinationId: string) => {
    setSelectedIds((prev) =>
      prev.includes(destinationId)
        ? prev.filter((id) => id !== destinationId)
        : [...prev, destinationId],
    )
  }, [])

  const submit = React.useCallback(async () => {
    if (submitting) return
    if (showDestinationPicker && selectedIds.length === 0) return
    const trimmed = label.trim()
    await onConfirm({
      label: trimmed.length > 0 ? trimmed : undefined,
      destinationIds:
        showDestinationPicker
          ? selectedIds
          : selectedIds.length > 0 && destinations.length > 0
            ? selectedIds
            : undefined,
    })
  }, [destinations.length, label, onConfirm, selectedIds, showDestinationPicker, submitting])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void submit()
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onOpenChange(false)
      }
    },
    [onOpenChange, submit],
  )

  const confirmDisabled = submitting || (showDestinationPicker && selectedIds.length === 0)

  const confirmLabel = submitting
    ? t('backups.ui.runNowDialog.starting', 'Starting…')
    : selectedIds.length > 1
      ? t('backups.ui.runNowDialog.confirmMultiple', 'Start backup ({count} destinations)', {
          count: selectedIds.length,
        })
      : t('backups.ui.runNowDialog.confirm', 'Start backup')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-testid="backups-run-now-dialog">
        <DialogHeader>
          <DialogTitle>{t('backups.ui.runNowDialog.title', 'Start encrypted backup now?')}</DialogTitle>
          <DialogDescription>
            {showDestinationPicker
              ? t(
                  'backups.ui.runNowDialog.descriptionMulti',
                  'Select one or more configured destinations. Plaintext backups are never created from the admin panel.',
                )
              : expectedDurationMs !== null
                ? t(
                    'backups.ui.runNowDialog.descriptionWithDuration',
                    'This queues a whole-database age-encrypted backup on the worker. Last completed backup took {duration}.',
                    { duration: formatDuration(expectedDurationMs, locale) },
                  )
                : t(
                    'backups.ui.runNowDialog.description',
                    'This queues a whole-database age-encrypted backup on the worker. Plaintext backups are never created from the admin panel.',
                  )}
          </DialogDescription>
        </DialogHeader>

        {showDestinationPicker ? (
          <div className="flex flex-col gap-2 py-1">
            <span className="text-sm font-medium text-foreground">
              {t('backups.ui.runNowDialog.destinationsLabel', 'Target destinations')}
            </span>
            <div
              className="flex flex-col gap-2"
              role="group"
              aria-label={t('backups.ui.runNowDialog.destinationsLabel', 'Target destinations')}
            >
              {destinations.map((dest) => {
                const disabledReason = getDestinationDisabledReason(dest, globalConfigured, t)
                const isDisabled = disabledReason !== null || submitting
                const isSelected = !isDisabled && selectedIds.includes(dest.id)
                const lastAge = formatHoursAgo(dest.lastCompletedAt, locale)
                const metaParts = [
                  dest.providerId,
                  dest.locationSummary ? dest.locationSummary.replace(/\s*·\s*/g, ' — ') : null,
                  lastAge
                    ? t('backups.ui.runNowDialog.lastBackupAge', 'Last backup {age} ago', {
                        age: lastAge,
                      })
                    : null,
                  dest.lastCompletedDurationMs !== null
                    ? formatDuration(dest.lastCompletedDurationMs, locale)
                    : null,
                ].filter(Boolean)

                return (
                  <Button
                    key={dest.id}
                    type="button"
                    variant="outline"
                    role="checkbox"
                    aria-checked={isSelected}
                    aria-disabled={isDisabled}
                    disabled={isDisabled}
                    onClick={() => {
                      if (!isDisabled) toggleDestination(dest.id)
                    }}
                    title={disabledReason ?? undefined}
                    data-testid={`backups-run-now-dest-${dest.id}`}
                    className={cn(
                      'h-auto w-full items-start justify-between gap-3 rounded-lg border p-3 text-left font-normal transition-colors duration-150',
                      isDisabled
                        ? 'cursor-not-allowed border-border bg-muted/30 opacity-50'
                        : isSelected
                          ? 'border-accent-indigo bg-accent-indigo/5 hover:bg-accent-indigo/10'
                          : 'border-border bg-card hover:bg-muted/30',
                    )}
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        aria-hidden
                        className={cn(
                          'mt-1 flex size-4 shrink-0 items-center justify-center rounded-sm border',
                          isSelected
                            ? 'border-accent-indigo bg-accent-indigo text-accent-indigo-foreground'
                            : 'border-input bg-background',
                        )}
                      >
                        {isSelected ? <Check className="size-3" /> : null}
                      </span>
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">
                            {dest.label}
                          </span>
                          <span className="rounded-md border border-border bg-muted/50 px-2 py-0 font-mono text-xs text-muted-foreground">
                            {dest.id}
                          </span>
                        </div>
                        {metaParts.length > 0 ? (
                          <span className="truncate text-xs text-muted-foreground">
                            {metaParts.join(' — ')}
                          </span>
                        ) : null}
                        {disabledReason ? (
                          <span
                            className="text-xs font-medium text-status-warning-text"
                            data-testid={`backups-run-now-dest-reason-${dest.id}`}
                          >
                            {disabledReason}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {dest.mode ? (
                      <StatusBadge variant="neutral">
                        {dest.mode === 'remote'
                          ? t('backups.ui.kpi.target.modeRemote', 'Remote')
                          : t('backups.ui.kpi.target.modeLocal', 'Local')}
                      </StatusBadge>
                    ) : null}
                  </Button>
                )
              })}
            </div>

            {selectedIds.length > 1 ? (
              <Alert
                status="information"
                style="lighter"
                size="sm"
                data-testid="backups-run-now-fifo-alert"
              >
                <AlertDescription>
                  {t(
                    'backups.ui.runNowDialog.fifoAlert',
                    'Selected destinations queue as independent runs and execute one at a time in FIFO order to protect PostgreSQL load.',
                  )}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-col gap-2 py-2">
          <Label htmlFor="backup-run-label">
            {t('backups.ui.runNowDialog.labelField', 'Optional label')}
          </Label>
          <Input
            id="backup-run-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            maxLength={120}
            placeholder={t('backups.ui.runNowDialog.labelPlaceholder', 'e.g. Pre-upgrade snapshot')}
            disabled={submitting}
          />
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
            onClick={() => void submit()}
            disabled={confirmDisabled}
            data-testid="backups-run-now-confirm"
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
