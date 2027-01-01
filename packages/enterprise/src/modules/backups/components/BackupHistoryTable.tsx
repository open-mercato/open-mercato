'use client'

import * as React from 'react'
import { Check } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { BackupStorageMode } from '@open-mercato/shared/lib/backups/storage-driver'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { TabEmptyState } from '@open-mercato/ui/backend/detail'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { BackupRunStatusBadge, BackupVerifyStatusBadge } from './BackupStatusBadge'
import { formatBytes, formatUtcTimestamp } from './format'
import type { BackupDestinationStatusDto, BackupRunDto } from './types'

export const FOREIGN_DESTINATION_FILTER = '__foreign__'

export interface BackupHistoryTableProps {
  runs: BackupRunDto[]
  loading: boolean
  hasMore: boolean
  loadingMore: boolean
  canManage: boolean
  busyRunId: string | null
  activeProviderId?: string | null
  activeTargetMode?: BackupStorageMode | null
  multiDestination?: boolean
  destinations?: BackupDestinationStatusDto[]
  defaultDestinationId?: string | null
  foreignArchiveCount?: number
  selectedDestinationId?: string | null
  onSelectDestination?: (destinationId: string | null) => void
  onLoadMore: () => void
  onVerify: (run: BackupRunDto) => void
  onResume: (run: BackupRunDto) => void
  onDownloadManifest: (run: BackupRunDto) => void
  onDelete: (run: BackupRunDto) => void
}

export function BackupHistoryTable({
  runs,
  loading,
  hasMore,
  loadingMore,
  canManage,
  busyRunId,
  activeProviderId,
  activeTargetMode,
  multiDestination = false,
  destinations = [],
  defaultDestinationId = null,
  foreignArchiveCount = 0,
  selectedDestinationId = null,
  onSelectDestination,
  onLoadMore,
  onVerify,
  onResume,
  onDownloadManifest,
  onDelete,
}: BackupHistoryTableProps) {
  const t = useT()
  const locale = useLocale()
  const isMultiDestination = multiDestination || destinations.length > 1

  const destinationLabelById = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const dest of destinations) {
      map.set(dest.id, dest.label)
    }
    return map
  }, [destinations])

  const columns = React.useMemo<ColumnDef<BackupRunDto>[]>(
    () => [
      {
        id: 'startedAt',
        header: t('backups.ui.history.columns.started', 'Started'),
        size: 220,
        cell: ({ row }) => (
          <div className="flex min-w-44 flex-col">
            <span className="whitespace-nowrap text-sm font-medium text-foreground">
              {formatUtcTimestamp(row.original.startedAt ?? row.original.createdAt, locale)}
            </span>
            {row.original.label ? (
              <span className="truncate text-xs text-muted-foreground">{row.original.label}</span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'trigger',
        header: t('backups.ui.history.columns.trigger', 'Trigger'),
        cell: ({ row }) => (
          <span className="text-sm text-foreground">
            {t(`backups.ui.trigger.${row.original.trigger}`, row.original.trigger)}
          </span>
        ),
      },
      {
        id: 'status',
        header: t('backups.ui.history.columns.status', 'Status'),
        cell: ({ row }) => (
          <div className="flex flex-col gap-1">
            <BackupRunStatusBadge status={row.original.status} />
            {row.original.errorCode ? (
              <span className="text-xs text-status-error-text">
                {row.original.errorCode === 'workspace_unavailable'
                  ? t('backups.errors.workspace_unavailable')
                  : t(`backups.ui.errorCodes.${row.original.errorCode}`, row.original.errorCode)}
              </span>
            ) : null}
            {row.original.resumable && !row.original.canResume ? (
              <span className="text-xs text-muted-foreground">
                {t(
                  'backups.ui.history.workspaceUnavailable',
                  'Resume unavailable on this host (workspace missing)',
                )}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: isMultiDestination ? 'destination' : 'provider',
        header: isMultiDestination
          ? t('backups.ui.history.columns.destination', 'Destination')
          : t('backups.ui.history.columns.provider', 'Provider'),
        cell: ({ row }) => {
          const isForeign = row.original.matchesActiveTarget === false
          const providerId = row.original.storageProviderId
          const matchedId = row.original.matchedDestinationId ?? row.original.storageDestinationId
          const resolvedLabel =
            row.original.destinationLabel ??
            (matchedId ? destinationLabelById.get(matchedId) ?? matchedId : null)

          if (isForeign) {
            return (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('backups.ui.history.previousTarget', 'Previous target')}
                </span>
                {providerId ? (
                  <span className="font-mono text-xs text-muted-foreground">{providerId}</span>
                ) : null}
              </div>
            )
          }

          if (isMultiDestination && resolvedLabel) {
            return (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">{resolvedLabel}</span>
                {providerId ? (
                  <span className="font-mono text-xs text-muted-foreground">{providerId}</span>
                ) : null}
              </div>
            )
          }

          return (
            <div className="flex flex-col gap-1">
              {providerId ? (
                <span className="font-mono text-xs text-foreground">{providerId}</span>
              ) : (
                <span className="text-xs text-muted-foreground">—</span>
              )}
            </div>
          )
        },
      },
      {
        id: 'consistency',
        header: t('backups.ui.history.columns.consistency', 'Consistency'),
        cell: ({ row }) => (
          <span className="text-sm text-muted-foreground">
            {row.original.consistency ?? '—'}
          </span>
        ),
      },
      {
        id: 'size',
        header: t('backups.ui.history.columns.size', 'Size'),
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-sm text-foreground">
            {formatBytes(row.original.sizeBytes, locale)}
          </span>
        ),
      },
      {
        id: 'verified',
        header: t('backups.ui.history.columns.verified', 'Verified'),
        cell: ({ row }) => row.original.verificationStale
          ? <BackupRunStatusBadge status="interrupted" />
          : <BackupVerifyStatusBadge status={row.original.verifyStatus} />,
      },
    ],
    [destinationLabelById, isMultiDestination, locale, t],
  )

  const renderRowActions = React.useCallback(
    (run: BackupRunDto) => {
      const items: RowActionItem[] = []
      const isBusy = busyRunId === run.id
      if (isBusy) return null

      const isForeign = run.matchesActiveTarget === false

      if (canManage && !isForeign && !run.deletionPending && run.status === 'completed' && (run.verifyStatus !== 'running' || run.verificationStale)) {
        items.push({
          id: 'verify',
          label:
            run.verifyStatus !== 'none'
              ? t('backups.ui.history.actions.verifyAgain', 'Verify again')
              : t('backups.ui.history.actions.verify', 'Verify'),
          onSelect: () => onVerify(run),
        })
      }

      if (canManage && !isForeign && run.resumable && run.canResume && (run.status === 'failed' || run.status === 'interrupted')) {
        items.push({
          id: 'resume',
          label: t('backups.ui.history.actions.resume', 'Resume'),
          onSelect: () => onResume(run),
        })
      }

      if (!isForeign && !run.deletionPending && run.manifestSha256 && run.status === 'completed') {
        items.push({
          id: 'manifest',
          label: t('backups.ui.history.actions.downloadManifest', 'Download manifest'),
          onSelect: () => onDownloadManifest(run),
        })
      }

      if (
        canManage &&
        !isForeign &&
        run.status !== 'pending' &&
        run.status !== 'running' &&
        run.status !== 'deleted' &&
        !run.isNewestCompleted
      ) {
        items.push({
          id: 'delete',
          label: t('backups.ui.history.actions.delete', 'Delete archive'),
          destructive: true,
          onSelect: () => onDelete(run),
        })
      }

      if (items.length === 0) return null
      return <RowActions items={items} />
    },
    [busyRunId, canManage, onDelete, onDownloadManifest, onResume, onVerify, t],
  )

  const totalArchives =
    destinations.reduce((sum, d) => sum + d.archiveCount, 0) + foreignArchiveCount

  const restoreHintDestinationId =
    selectedDestinationId === FOREIGN_DESTINATION_FILTER
      ? '<DESTINATION_ID>'
      : selectedDestinationId
        ? selectedDestinationId
        : defaultDestinationId ?? '<DESTINATION_ID>'

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 shadow-sm"
      data-testid="backups-history-section"
    >
      {isMultiDestination && onSelectDestination ? (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label={t('backups.ui.history.filterAriaLabel', 'Filter history by destination')}
          data-testid="backups-history-destination-filters"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={selectedDestinationId === null}
            onClick={() => onSelectDestination(null)}
            data-testid="backups-history-filter-all"
            className={cn(
              'h-auto inline-flex items-center gap-1 rounded-md border px-3 py-1 text-xs font-medium transition-colors duration-150',
              selectedDestinationId === null
                ? 'border-accent-indigo bg-accent-indigo/5 text-foreground hover:bg-accent-indigo/10 hover:text-accent-indigo'
                : 'border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground',
            )}
          >
            {selectedDestinationId === null ? (
              <Check className="size-3 text-accent-indigo" aria-hidden />
            ) : null}
            {t('backups.ui.history.filterAll', 'All ({count})', { count: totalArchives })}
          </Button>

          {destinations.map((dest) => {
            const active = selectedDestinationId === dest.id
            return (
              <Button
                key={dest.id}
                type="button"
                variant="outline"
                size="sm"
                aria-pressed={active}
                onClick={() => onSelectDestination(active ? null : dest.id)}
                data-testid={`backups-history-filter-${dest.id}`}
                className={cn(
                  'h-auto inline-flex items-center gap-1 rounded-md border px-3 py-1 text-xs font-medium transition-colors duration-150',
                  active
                    ? 'border-accent-indigo bg-accent-indigo/5 text-foreground hover:bg-accent-indigo/10 hover:text-accent-indigo'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                )}
              >
                {active ? <Check className="size-3 text-accent-indigo" aria-hidden /> : null}
                {`${dest.label} (${dest.archiveCount})`}
              </Button>
            )
          })}

          {foreignArchiveCount > 0 || selectedDestinationId === FOREIGN_DESTINATION_FILTER ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={selectedDestinationId === FOREIGN_DESTINATION_FILTER}
              onClick={() =>
                onSelectDestination(
                  selectedDestinationId === FOREIGN_DESTINATION_FILTER
                    ? null
                    : FOREIGN_DESTINATION_FILTER,
                )
              }
              data-testid="backups-history-filter-__foreign__"
              className={cn(
                'h-auto inline-flex items-center gap-1 rounded-md border px-3 py-1 text-xs font-medium transition-colors duration-150',
                selectedDestinationId === FOREIGN_DESTINATION_FILTER
                  ? 'border-accent-indigo bg-accent-indigo/5 text-foreground hover:bg-accent-indigo/10 hover:text-accent-indigo'
                  : 'border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground',
              )}
            >
              {selectedDestinationId === FOREIGN_DESTINATION_FILTER ? (
                <Check className="size-3 text-accent-indigo" aria-hidden />
              ) : null}
              {t('backups.ui.history.filterPreviousTarget', 'Previous target ({count})', {
                count: foreignArchiveCount,
              })}
            </Button>
          ) : null}
        </div>
      ) : null}

      <DataTable<BackupRunDto>
        title={t('backups.ui.history.title', 'History')}
        columns={columns}
        data={runs}
        isLoading={loading}
        rowActions={renderRowActions}
        emptyState={
          <TabEmptyState
            title={
              selectedDestinationId
                ? t('backups.ui.history.emptyFiltered', 'No backup runs recorded for this destination yet.')
                : t('backups.ui.history.empty', 'No backup runs recorded yet.')
            }
          />
        }
      />

      {hasMore ? (
        <div className="flex justify-center pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore
              ? t('backups.ui.history.loadingMore', 'Loading…')
              : t('backups.ui.history.loadMore', 'Load older runs')}
          </Button>
        </div>
      ) : null}

      <div
        className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        data-testid="backups-restore-hint"
      >
        {isMultiDestination ? (
          <span>
            {t(
              'backups.ui.history.restoreHintDestination',
              'Restore: mercato-backup restore --destination {destinationId} --artifact-id <BACKUP_ID> --target-service <service> (see operator guide). No restore over HTTP.',
              { destinationId: restoreHintDestinationId },
            )}
          </span>
        ) : activeTargetMode === 'remote' && activeProviderId ? (
          <span>
            {t(
              'backups.ui.history.restoreHintRemote',
              'Restore: OM_BACKUP_STORAGE_PROVIDER={providerId} mercato-backup restore --artifact-id <BACKUP_ID> --target-service <service> (see operator guide). No restore over HTTP.',
              { providerId: activeProviderId },
            )}
          </span>
        ) : (
          t(
            'backups.ui.history.restoreHint',
            'Restore: mercato-backup restore --artifact <path> --target-service <service> (see operator guide). No restore over HTTP.',
          )
        )}
      </div>
    </section>
  )
}
