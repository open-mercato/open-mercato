'use client'

import {
  Check,
  Cloud,
  Filter,
  HardDrive,
  Play,
  Server,
} from 'lucide-react'
import type { BackupStorageKind } from '@open-mercato/shared/lib/backups/storage-driver'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { formatBytes, formatHoursAgo } from './format'
import type { BackupDestinationStatusDto, BackupScheduleDto } from './types'

export interface BackupDestinationsGridProps {
  destinations: BackupDestinationStatusDto[]
  schedules?: BackupScheduleDto[]
  selectedDestinationId: string | null
  canManage: boolean
  globalConfigured: boolean
  onRunNowForDestination: (destinationId: string) => void
  onToggleFilterDestination: (destinationId: string) => void
}

function renderKindIcon(kind: BackupStorageKind | null) {
  if (kind === 'ssh') return <Server className="size-4" aria-hidden />
  if (kind === 'directory') return <HardDrive className="size-4" aria-hidden />
  return <Cloud className="size-4" aria-hidden />
}

function formatDestinationLocation(
  destination: BackupDestinationStatusDto,
  t: ReturnType<typeof useT>,
): string {
  if (destination.locationSummary) {
    return destination.locationSummary.replace(/\s*·\s*/g, ' — ')
  }
  if (destination.kind === 'ssh') {
    return (
      [destination.host, destination.prefix ?? destination.directoryName]
        .filter(Boolean)
        .join(' — ') || '—'
    )
  }
  if (destination.kind === 'azure-blob') {
    return (
      [
        destination.container
          ? `${destination.container}${destination.prefix ? `/${destination.prefix}` : ''}`
          : null,
        destination.endpointHost,
      ]
        .filter(Boolean)
        .join(' — ') || '—'
    )
  }
  if (destination.kind && destination.kind !== 'directory') {
    return (
      [
        destination.bucket
          ? `${destination.bucket}${destination.prefix ? `/${destination.prefix}` : ''}`
          : null,
        destination.region,
        destination.endpointHost,
      ]
        .filter(Boolean)
        .join(' — ') || '—'
    )
  }
  if (destination.kind === 'directory') {
    return destination.directoryName ?? '—'
  }
  return t('backups.ui.destinations.noLocation', 'Target not configured')
}

function resolveDestinationStatusBadge(
  destination: BackupDestinationStatusDto,
  t: ReturnType<typeof useT>,
): { variant: StatusBadgeVariant; label: string } {
  if (!destination.configured) {
    return {
      variant: 'warning',
      label: t('backups.ui.destination.incomplete', 'Setup incomplete'),
    }
  }
  if (destination.activeRunId) {
    return {
      variant: 'info',
      label: t('backups.ui.status.running', 'Running'),
    }
  }
  if (destination.pendingRunId) {
    return {
      variant: 'info',
      label: t('backups.ui.status.pending', 'Queued'),
    }
  }
  if (destination.freshnessState === 'ok') {
    return {
      variant: 'success',
      label: t('backups.ui.kpi.freshness.ok', 'Fresh'),
    }
  }
  if (destination.freshnessState === 'stale') {
    return {
      variant: 'warning',
      label: t('backups.ui.kpi.freshness.stale', 'Stale'),
    }
  }
  return {
    variant: 'neutral',
    label: t('backups.ui.kpi.freshness.never', 'Never'),
  }
}

export function BackupDestinationsGrid({
  destinations,
  schedules = [],
  selectedDestinationId,
  canManage,
  globalConfigured,
  onRunNowForDestination,
  onToggleFilterDestination,
}: BackupDestinationsGridProps) {
  const t = useT()
  const locale = useLocale()

  if (destinations.length === 0) return null

  const gridColsClass =
    destinations.length === 1
      ? 'grid-cols-1'
      : destinations.length === 2
        ? 'grid-cols-1 md:grid-cols-2'
        : 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'

  return (
    <section
      className="flex flex-col gap-3"
      data-testid="backups-destinations-grid"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t('backups.ui.destinations.title', 'Storage destinations')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t(
              'backups.ui.destinations.subtitle',
              'Each destination maintains independent freshness, retention protection, and schedules. Credentials remain host environment variables only.',
            )}
          </p>
        </div>
        <span className="text-xs text-muted-foreground">
          {t('backups.ui.destinations.count', '{configured} / {total} configured', {
            configured: destinations.filter((d) => d.configured).length,
            total: destinations.length,
          })}
        </span>
      </div>

      <div className={cn('grid gap-4', gridColsClass)}>
        {destinations.map((destination) => {
          const isSelected = selectedDestinationId === destination.id
          const isBusy = Boolean(destination.activeRunId || destination.pendingRunId)
          const canTrigger = canManage && globalConfigured && destination.configured && !isBusy
          const statusBadge = resolveDestinationStatusBadge(destination, t)
          const locationText = formatDestinationLocation(destination, t)
          const lastAge = formatHoursAgo(destination.lastCompletedAt, locale)
          const destEnabledSchedules = schedules.filter(
            (s) => s.destinationId === destination.id && s.enabled,
          )
          const scheduleCount =
            destination.scheduleCount > 0 ? destination.scheduleCount : destEnabledSchedules.length

          return (
            <article
              key={destination.id}
              data-testid={`backups-destination-card-${destination.id}`}
              className={cn(
                'flex flex-col justify-between gap-4 rounded-xl border p-4 shadow-sm transition-colors duration-150',
                isSelected
                  ? 'border-accent-indigo bg-accent-indigo/5'
                  : 'border-border bg-card',
              )}
            >
              <div className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
                      {renderKindIcon(destination.kind)}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-foreground">
                        {destination.label}
                      </h3>
                      {destination.isDefault && destinations.length > 1 ? (
                        <StatusBadge variant="neutral" appearance="stroke">
                          {t('backups.ui.destinations.defaultBadge', 'Default')}
                        </StatusBadge>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center justify-end gap-2">
                    <StatusBadge variant={statusBadge.variant} dot>
                      {statusBadge.label}
                    </StatusBadge>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="inline-flex max-w-full items-center truncate rounded-md border border-border bg-muted/50 px-2 py-1 font-mono text-xs text-foreground"
                    data-testid={`backups-destination-slug-${destination.id}`}
                    title={
                      destination.providerId
                        ? `${destination.id} — ${destination.providerId}`
                        : destination.id
                    }
                  >
                    {destination.providerId
                      ? `${destination.id} — ${destination.providerId}`
                      : destination.id}
                  </span>
                  {destination.mode ? (
                    <StatusBadge variant="neutral">
                      {destination.mode === 'remote'
                        ? t('backups.ui.kpi.target.modeRemote', 'Remote')
                        : t('backups.ui.kpi.target.modeLocal', 'Local')}
                    </StatusBadge>
                  ) : null}
                </div>

                <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                  <div className="col-span-2 flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t('backups.ui.destinations.locationLabel', 'Location')}
                    </dt>
                    <dd
                      className="truncate font-mono text-foreground"
                      title={locationText}
                    >
                      {locationText}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t('backups.ui.destinations.retentionLabel', 'Retention')}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {t('backups.ui.destinations.retentionValue', '{days}d (fresh {hours}h)', {
                        days: destination.retentionDays,
                        hours: destination.freshnessHours,
                      })}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t('backups.ui.destinations.archivesLabel', 'Archives')}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {t('backups.ui.destinations.archivesValue', '{count} archives — {size}', {
                        count: destination.archiveCount,
                        size: formatBytes(destination.totalSizeBytes, locale),
                      })}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t('backups.ui.destinations.schedulesLabel', 'Schedules')}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {scheduleCount > 0
                        ? t('backups.ui.destinations.scheduleCount', '{count} active', {
                            count: scheduleCount,
                          })
                        : t('backups.ui.destinations.noSchedules', 'None active')}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-1">
                    <dt className="text-muted-foreground">
                      {t('backups.ui.destinations.lastBackupLabel', 'Last backup')}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {lastAge
                        ? t('backups.ui.destinations.lastBackupAgo', '{age} ago', { age: lastAge })
                        : t('backups.ui.destinations.neverBackedUp', 'Never')}
                    </dd>
                  </div>
                </dl>

                {!destination.configured && (destination.missing.length > 0 || destination.errorCode) ? (
                  <Alert
                    status="warning"
                    style="lighter"
                    size="sm"
                    data-testid={`backups-destination-missing-${destination.id}`}
                  >
                    <AlertDescription>
                      <div className="flex flex-col gap-1 text-xs">
                        {destination.errorCode ? (
                          <span className="font-medium">
                            {t(
                              `backups.ui.destinationErrors.${destination.errorCode}`,
                              destination.errorCode,
                            )}
                          </span>
                        ) : null}
                        {destination.missing.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4">
                            {destination.missing.map((envVar) => {
                              const hint = destination.missingHints?.find((h) => h.envVar === envVar)
                              const hintText = hint
                                ? hint.hintKey
                                  ? t(hint.hintKey, hint.defaultHint)
                                  : hint.defaultHint
                                : null
                              return (
                                <li key={envVar}>
                                  <code className="font-mono">{envVar}</code>
                                  {hintText ? ` — ${hintText}` : null}
                                </li>
                              )
                            })}
                          </ul>
                        ) : null}
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canTrigger}
                  onClick={() => onRunNowForDestination(destination.id)}
                  data-testid={`backups-destination-run-now-${destination.id}`}
                >
                  <Play className="size-3" aria-hidden />
                  {destination.activeRunId
                    ? t('backups.ui.status.running', 'Running')
                    : destination.pendingRunId
                      ? t('backups.ui.status.pending', 'Queued')
                      : t('backups.ui.header.runNow', 'Back up now')}
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={isSelected}
                  onClick={() => onToggleFilterDestination(destination.id)}
                  data-testid={`backups-destination-filter-${destination.id}`}
                  className={cn(
                    isSelected
                      ? 'border border-accent-indigo bg-accent-indigo/10 text-foreground hover:bg-accent-indigo/10 hover:text-accent-indigo'
                      : undefined,
                  )}
                >
                  {isSelected ? (
                    <Check className="size-3 text-accent-indigo" aria-hidden />
                  ) : (
                    <Filter className="size-3" aria-hidden />
                  )}
                  {isSelected
                    ? t('backups.ui.destinations.filteringHistory', 'Filtering history')
                    : t('backups.ui.destinations.filterHistory', 'Filter history')}
                </Button>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
