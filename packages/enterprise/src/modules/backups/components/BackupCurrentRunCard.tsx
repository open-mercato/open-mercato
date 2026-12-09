'use client'

import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { TabEmptyState } from '@open-mercato/ui/backend/detail'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { BackupRunStatusBadge } from './BackupStatusBadge'
import { formatBytes } from './format'
import type { BackupRunDto } from './types'

interface BackupCurrentRunCardProps {
  activeRun: BackupRunDto | null
}

export function BackupCurrentRunCard({ activeRun }: BackupCurrentRunCardProps) {
  const t = useT()
  const locale = useLocale()
  const progress = activeRun?.progress

  return (
    <section
      id="current-run"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5"
      data-testid="backups-current-run-card"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-foreground">
          {t('backups.ui.currentRun.title', 'Current run')}
        </h2>
        {activeRun ? <BackupRunStatusBadge status={activeRun.status} /> : null}
      </div>

      {!activeRun ? (
        <TabEmptyState
          title={t('backups.ui.currentRun.idle', 'No backup is running.')}
          className="flex-1"
        />
      ) : (
        <div className="flex flex-col gap-4">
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
        </div>
      )}
    </section>
  )
}
