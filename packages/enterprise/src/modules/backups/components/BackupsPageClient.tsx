'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { BackupCurrentRunCard } from './BackupCurrentRunCard'
import { BackupHistoryTable } from './BackupHistoryTable'
import { BackupKpiRow } from './BackupKpiRow'
import { BackupRunNowDialog } from './BackupRunNowDialog'
import { BackupScheduleCard } from './BackupScheduleCard'
import type {
  BackupRunDto,
  BackupRunsListDto,
  BackupScheduleDto,
  BackupSchedulesResponseDto,
  BackupStatusDto,
} from './types'

const MISSING_ENV_HINTS: Record<string, string> = {
  OM_BACKUP_RECIPIENTS_FILE: 'path to owner-only age X25519 public recipients file',
  OM_BACKUP_TARGET: 'set OM_BACKUP_S3_BUCKET or OM_BACKUP_OUTPUT_DIR for encrypted archive storage',
  OM_BACKUP_OUTPUT_DIR: 'absolute path to owner-only directory target',
  OM_BACKUP_WORKSPACE: 'persistent private workspace directory for worker staging and resume',
  OM_BACKUP_S3_CREDENTIALS: 'set OM_BACKUP_S3_ACCESS_KEY_ID and OM_BACKUP_S3_SECRET_ACCESS_KEY',
  OM_BACKUP_S3_ENDPOINT: 'valid http:// or https:// endpoint URL for S3-compatible target',
  OM_BACKUP_SOURCE_SERVICE: 'PostgreSQL pg_service name for the database to back up',
}

export interface BackupsPageClientProps {
  initialPermissions?: {
    canManage: boolean
    canSchedule: boolean
  }
}

export function BackupsPageClient({ initialPermissions }: BackupsPageClientProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [status, setStatus] = React.useState<BackupStatusDto | null>(null)
  const [runs, setRuns] = React.useState<BackupRunDto[]>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [hasMore, setHasMore] = React.useState(false)
  const [activeRun, setActiveRun] = React.useState<BackupRunDto | null>(null)
  const [schedules, setSchedules] = React.useState<BackupScheduleDto[]>([])
  const [schedulerAvailable, setSchedulerAvailable] = React.useState(true)
  const [loading, setLoading] = React.useState(true)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [runNowOpen, setRunNowOpen] = React.useState(false)
  const [submittingRunNow, setSubmittingRunNow] = React.useState(false)
  const [busyRunId, setBusyRunId] = React.useState<string | null>(null)

  const loadAll = React.useCallback(async () => {
    const [statusRes, runsRes, schedulesRes] = await Promise.all([
      apiCall<BackupStatusDto>('/api/backups/status'),
      apiCall<BackupRunsListDto>('/api/backups/runs?pageSize=25'),
      apiCall<BackupSchedulesResponseDto>('/api/backups/schedules'),
    ])

    if (!statusRes.ok || !statusRes.result) {
      setError(t('backups.ui.errors.loadFailed', 'Failed to load backup status.'))
      setLoading(false)
      return
    }

    setError(null)
    setStatus(statusRes.result)

    if (runsRes.ok && runsRes.result) {
      setRuns(runsRes.result.items)
      setNextCursor(runsRes.result.nextCursor)
      setHasMore(runsRes.result.hasMore)
      const current =
        runsRes.result.items.find((r) => r.status === 'running' || r.status === 'pending') ?? null
      setActiveRun(current)
    }

    if (schedulesRes.ok && schedulesRes.result) {
      setSchedulerAvailable(schedulesRes.result.schedulerAvailable)
      setSchedules(schedulesRes.result.schedules)
    } else {
      setSchedulerAvailable(statusRes.result.schedulerAvailable)
    }

    setLoading(false)
  }, [t])

  const pollActiveRun = React.useCallback(async (runId: string) => {
    const res = await apiCall<{ run: BackupRunDto }>(`/api/backups/runs/${runId}`)
    if (!res.ok || !res.result?.run) return
    const updated = res.result.run
    if (updated.status === 'running' || updated.status === 'pending') {
      setActiveRun(updated)
      setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))
    } else {
      setActiveRun(null)
      await loadAll()
    }
  }, [loadAll])

  React.useEffect(() => {
    void loadAll()
  }, [loadAll])

  // Real-time refresh on SSE backup events
  useAppEvent('backups.run.*', () => {
    void loadAll()
  })
  useAppEvent('backups.verify.*', () => {
    void loadAll()
  })

  // Poll active run or running verification every 2s for live per-entity progress
  const activeRunId = activeRun?.id ?? status?.activeRunId ?? null
  const hasRunningVerify = runs.some((r) => r.verifyStatus === 'running')

  React.useEffect(() => {
    if (!activeRunId && !hasRunningVerify) return
    const timer = setInterval(() => {
      if (activeRunId) {
        void pollActiveRun(activeRunId)
      } else {
        void loadAll()
      }
    }, 2000)
    return () => clearInterval(timer)
  }, [activeRunId, hasRunningVerify, loadAll, pollActiveRun])

  const handleLoadMore = React.useCallback(async () => {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const res = await apiCall<BackupRunsListDto>(
        `/api/backups/runs?pageSize=25&cursor=${encodeURIComponent(nextCursor)}`,
      )
      if (res.ok && res.result) {
        setRuns((prev) => [...prev, ...res.result!.items])
        setNextCursor(res.result.nextCursor)
        setHasMore(res.result.hasMore)
      }
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, nextCursor])

  const handleConfirmRunNow = React.useCallback(
    async (label?: string) => {
      setSubmittingRunNow(true)
      try {
        const res = await apiCall<{ runId?: string; progressJobId?: string | null; error?: string }>(
          '/api/backups/runs',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(label ? { label } : {}),
          },
        )
        if (!res.ok) {
          flash(
            res.result?.error ?? t('backups.ui.errors.runStartFailed', 'Could not start backup.'),
            'error',
          )
          return
        }
        setRunNowOpen(false)
        flash(t('backups.ui.flash.runQueued', 'Encrypted backup queued.'), 'success')
        await loadAll()
      } finally {
        setSubmittingRunNow(false)
      }
    },
    [loadAll, t],
  )

  const handleVerify = React.useCallback(
    async (run: BackupRunDto) => {
      setBusyRunId(run.id)
      try {
        const res = await apiCall<{ runId?: string; error?: string }>(
          `/api/backups/runs/${run.id}/verify`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        )
        if (!res.ok) {
          flash(
            res.result?.error ?? t('backups.ui.errors.verifyFailed', 'Could not queue verification.'),
            'error',
          )
          return
        }
        flash(t('backups.ui.flash.verifyQueued', 'Offline verification queued.'), 'success')
        await loadAll()
      } finally {
        setBusyRunId(null)
      }
    },
    [loadAll, t],
  )

  const handleResume = React.useCallback(
    async (run: BackupRunDto) => {
      setBusyRunId(run.id)
      try {
        const res = await apiCall<{ runId?: string; error?: string }>(
          `/api/backups/runs/${run.id}/resume`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        )
        if (!res.ok) {
          flash(
            res.result?.error ?? t('backups.ui.errors.resumeFailed', 'Could not resume backup.'),
            'error',
          )
          return
        }
        flash(t('backups.ui.flash.resumeQueued', 'Backup resume queued.'), 'success')
        await loadAll()
      } finally {
        setBusyRunId(null)
      }
    },
    [loadAll, t],
  )

  const handleDownloadManifest = React.useCallback((run: BackupRunDto) => {
    window.open(`/api/backups/runs/${run.id}/manifest?download=1`, '_blank', 'noopener,noreferrer')
  }, [])

  const handleDelete = React.useCallback(
    async (run: BackupRunDto) => {
      const ok = await confirm({
        title: t('backups.ui.deleteDialog.title', 'Delete backup archive?'),
        text: t(
          'backups.ui.deleteDialog.text',
          'This removes the encrypted archive from target storage and marks the history entry as deleted. The newest completed backup is always protected.',
        ),
        confirmText: t('backups.ui.deleteDialog.confirm', 'Delete archive'),
        variant: 'destructive',
      })
      if (!ok) return

      setBusyRunId(run.id)
      try {
        const res = await apiCall<{ id?: string; error?: string }>(
          `/api/backups/runs/${run.id}`,
          { method: 'DELETE' },
        )
        if (!res.ok) {
          flash(
            res.result?.error ?? t('backups.ui.errors.deleteFailed', 'Could not delete backup archive.'),
            'error',
          )
          return
        }
        flash(t('backups.ui.flash.deleted', 'Backup archive deleted.'), 'success')
        await loadAll()
      } finally {
        setBusyRunId(null)
      }
    },
    [confirm, loadAll, t],
  )

  if (loading) {
    return <LoadingMessage label={t('backups.ui.loading', 'Loading backup status…')} />
  }

  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={
          <Button type="button" variant="outline" onClick={() => void loadAll()}>
            {t('backups.ui.common.retry', 'Retry')}
          </Button>
        }
      />
    )
  }

  const configured = Boolean(status?.configured)
  const isRunning = Boolean(activeRun || status?.activeRunId)
  const canManage = status?.permissions?.canManage ?? initialPermissions?.canManage ?? false
  const canSchedule = status?.permissions?.canSchedule ?? initialPermissions?.canSchedule ?? false
  const primarySchedule = schedules[0] ?? null
  const extraSchedules = schedules.slice(1)

  return (
    <div className="flex flex-col gap-6" data-testid="backups-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {t('backups.ui.header.title', 'Backups')}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t(
              'backups.ui.header.subtitle',
              'Whole-database encrypted backups for this instance. Restore stays a command-line operation for operators.',
            )}
          </p>
        </div>

        <div className="flex items-center gap-3">
          {isRunning ? (
            <a
              href="#current-run"
              className="text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
            >
              {t('backups.ui.header.viewRunning', 'View current run')}
            </a>
          ) : null}
          <Button
            type="button"
            onClick={() => setRunNowOpen(true)}
            disabled={!canManage || !configured || isRunning}
            data-testid="backups-run-now-button"
          >
            {t('backups.ui.header.runNow', 'Back up now')}
          </Button>
        </div>
      </div>

      {!configured && status ? (
        <Alert status="warning" style="lighter" data-testid="backups-not-configured-banner">
          <AlertTitle>
            {t('backups.ui.unconfigured.title', 'Backups are not configured yet')}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-col gap-2">
              <p>
                {t(
                  'backups.ui.unconfigured.description',
                  'Configure these environment variables on your app and worker hosts, then reload. Target credentials and key material are never stored or shown in the admin panel.',
                )}
              </p>
              <ul className="list-disc space-y-1 pl-5 text-xs">
                {status.missing.map((item) => (
                  <li key={item} data-testid={`backups-missing-${item}`}>
                    <code>{item}</code>
                    {' — '}
                    {t(
                      `backups.ui.unconfigured.items.${item}`,
                      MISSING_ENV_HINTS[item] ?? item,
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      <BackupKpiRow status={status} loading={false} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <BackupScheduleCard
          configured={configured}
          schedulerAvailable={schedulerAvailable}
          schedule={primarySchedule}
          extraSchedules={extraSchedules}
          canEdit={canSchedule}
          onSaved={(updated) => {
            setSchedulerAvailable(updated.schedulerAvailable)
            setSchedules(updated.schedules)
          }}
        />

        <BackupCurrentRunCard activeRun={activeRun} />
      </div>

      <BackupHistoryTable
        runs={runs}
        loading={false}
        hasMore={hasMore}
        loadingMore={loadingMore}
        canManage={canManage}
        busyRunId={busyRunId}
        onLoadMore={() => void handleLoadMore()}
        onVerify={(run) => void handleVerify(run)}
        onResume={(run) => void handleResume(run)}
        onDownloadManifest={handleDownloadManifest}
        onDelete={(run) => void handleDelete(run)}
      />

      <BackupRunNowDialog
        open={runNowOpen}
        onOpenChange={setRunNowOpen}
        expectedDurationMs={status?.lastCompletedDurationMs ?? null}
        submitting={submittingRunNow}
        onConfirm={handleConfirmRunNow}
      />

      {ConfirmDialogElement}
    </div>
  )
}
