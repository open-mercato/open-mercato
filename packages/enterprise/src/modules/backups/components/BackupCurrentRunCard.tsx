'use client'

import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { TabEmptyState } from '@open-mercato/ui/backend/detail'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { BackupRunStatusBadge } from './BackupStatusBadge'
import { formatBytes } from './format'
import type { BackupQueuedRunSummaryDto, BackupRunDto } from './types'

export interface BackupCurrentRunCardProps {
  activeRun: BackupRunDto | null
  queuedRuns?: BackupQueuedRunSummaryDto[]
}

export function BackupCurrentRunCard({
  activeRun,
  queuedRuns = [],
}: BackupCurrentRunCardProps) {
  const t = useT()
  const locale = useLocale()
  const progress = activeRun?.progress
  const waitingQueue = queuedRuns.filter((item) => item.id !== activeRun?.id)
  const activeDestLabel = activeRun?.destinationLabel ?? activeRun?.storageDestinationId ?? null

  return (
    <section
      id="current-run"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
      data-testid="backups-current-run-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {t('backups.ui.currentRun.title', 'Current run')}
          </h2>
          {activeRun && activeDestLabel ? (
            <span
              className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-1 text-xs font-medium text-foreground"
              data-testid="backups-current-run-destination"
            >
              {activeDestLabel}
            </span>
          ) : null}
        </div>
        {activeRun ? <BackupRunStatusBadge status={activeRun.status} /> : null}
      </div>

      {!activeRun && waitingQueue.length === 0 ? (
        <TabEmptyState
          title={t('backups.ui.currentRun.idle', 'No backup is running.')}
          className="flex-1"
        />
      ) : (
        <div className="flex flex-col gap-4">
          {activeRun ? (
            <>
              <Progress
                value={progress?.percent ?? 0}
                label={
                  activeRun.label ||
                  (activeRun.trigger === 'manual'
                    ? t('backups.ui.currentRun.manualTitle', 'Manual backup')
                    : t('backups.ui.currentRun.scheduledTitle', 'Scheduled backup'))
                }
                showValue
                tone={activeRun.status === 'failed' ? 'destructive' : 'accent'}
                description={
                  progress
                    ? t('backups.ui.currentRun.summary', '{done} / {total} entities · {bytes}', {
                        done: progress.entitiesDone,
                        total: progress.entitiesTotal,
                        bytes: formatBytes(progress.bytesDone, locale),
                      })
                    : t('backups.ui.currentRun.starting', 'Preparing encrypted snapshot…')
                }
              />

              <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
                {progress?.recentCompleted?.map((entity) => (
                  <div
                    key={`done-${entity.entityKey}`}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {entity.label}
                    </span>
                    <div className="w-28 shrink-0">
                      <Progress value={100} size="sm" tone="success" />
                    </div>
                    <span className="w-16 shrink-0 text-right text-status-success-text">
                      {t('backups.ui.currentRun.entityDone', 'done')}
                    </span>
                  </div>
                ))}

                {progress?.runningEntities?.map((entity) => (
                  <div
                    key={`run-${entity.entityKey}`}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {entity.label}
                    </span>
                    <div className="w-28 shrink-0">
                      <Progress value={entity.percent} size="sm" tone="accent" />
                    </div>
                    <span className="w-16 shrink-0 text-right text-status-info-text">
                      {t('backups.ui.currentRun.entityRunning', 'running')}
                    </span>
                  </div>
                ))}

                {progress && progress.entitiesQueued > 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    {t('backups.ui.currentRun.queuedCount', '… {count} queued', {
                      count: progress.entitiesQueued,
                    })}
                  </div>
                ) : null}

                {!progress ||
                (progress.runningEntities.length === 0 &&
                  progress.recentCompleted.length === 0 &&
                  progress.entitiesQueued === 0) ? (
                  <div className="px-3 py-3 text-xs text-muted-foreground">
                    {t('backups.ui.currentRun.waitingEvents', 'Waiting for per-entity progress events…')}
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {waitingQueue.length > 0 ? (
            <div className="flex flex-col gap-2" data-testid="backups-queued-runs">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                  {t('backups.ui.currentRun.queuedNextTitle', 'Queued next ({count})', {
                    count: waitingQueue.length,
                  })}
                </h3>
                <span className="text-xs text-muted-foreground">
                  {t('backups.ui.currentRun.fifoOrder', 'FIFO sequential order')}
                </span>
              </div>
              <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-muted/30">
                {waitingQueue.map((item, index) => (
                  <div
                    key={item.id}
                    data-testid={`backups-queued-run-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-mono text-muted-foreground">{`#${index + 1}`}</span>
                      <span className="font-medium text-foreground">
                        {item.destinationLabel ?? item.destinationId ?? '—'}
                      </span>
                      {item.providerId ? (
                        <span className="font-mono text-muted-foreground">{item.providerId}</span>
                      ) : null}
                      {item.label ? (
                        <span className="truncate text-muted-foreground">{`— ${item.label}`}</span>
                      ) : null}
                    </div>
                    <StatusBadge variant="info" dot>
                      {t('backups.ui.status.pending', 'Queued')}
                    </StatusBadge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
