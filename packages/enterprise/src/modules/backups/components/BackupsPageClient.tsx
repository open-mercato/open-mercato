'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { BackupCurrentRunCard } from './BackupCurrentRunCard'
import { BackupCustodyBar } from './BackupCustodyBar'
import { BackupDestinationCard } from './BackupDestinationCard'
import { BackupDestinationsGrid } from './BackupDestinationsGrid'
import { BackupHistoryTable } from './BackupHistoryTable'
import { BackupKpiRow } from './BackupKpiRow'
import { BackupRunNowDialog, type BackupRunNowConfirmOptions } from './BackupRunNowDialog'
import { BackupScheduleCard } from './BackupScheduleCard'
import { BackupSchedulesPanel } from './BackupSchedulesPanel'
import type {
  BackupRunDto,
  BackupRunsListDto,
  BackupScheduleDto,
  BackupSchedulesResponseDto,
  BackupStatusDto,
} from './types'

const BACKUPS_MUTATION_CONTEXT_ID = 'backups:runs'
const LIVE_REFRESH_INTERVAL_MS = 2000
const IDLE_REFRESH_INTERVAL_MS = 15000

type BackupAction = 'create' | 'verify' | 'resume' | 'delete'

type CreateRunPayload = {
  label?: string
  destinationId?: string
  destinationIds?: string[]
}

const MISSING_ENV_HINTS: Record<string, string> = {
  OM_BACKUP_RECIPIENTS_FILE: 'path to owner-only age X25519 public recipients file',
  OM_BACKUP_TARGET: 'set OM_BACKUP_STORAGE_PROVIDER, OM_BACKUP_S3_BUCKET, or OM_BACKUP_OUTPUT_DIR for encrypted archive storage',
  OM_BACKUP_STORAGE_PROVIDER: 'registered backup storage provider ID (e.g. open-mercato/cloudflare-r2, open-mercato/gcs, open-mercato/azure-blob, open-mercato/ssh)',
  OM_BACKUP_OUTPUT_DIR: 'absolute path to owner-only directory target',
  OM_BACKUP_WORKSPACE: 'persistent private workspace directory for worker staging and resume',
  OM_BACKUP_S3_BUCKET: 'target S3 bucket name',
  OM_BACKUP_S3_CREDENTIALS: 'set OM_BACKUP_S3_ACCESS_KEY_ID and OM_BACKUP_S3_SECRET_ACCESS_KEY',
  OM_BACKUP_S3_ENDPOINT: 'valid http:// or https:// endpoint URL for S3-compatible target',
  OM_BACKUP_R2_ACCOUNT_ID: 'Cloudflare account ID for the R2 storage endpoint',
  OM_BACKUP_R2_BUCKET: 'target Cloudflare R2 bucket name',
  OM_BACKUP_R2_ACCESS_KEY_ID: 'Cloudflare R2 S3-API access key ID',
  OM_BACKUP_R2_SECRET_ACCESS_KEY: 'Cloudflare R2 S3-API secret access key',
  OM_BACKUP_GCS_BUCKET: 'target Google Cloud Storage bucket name',
  OM_BACKUP_AZURE_CONTAINER: 'target Azure Blob Storage container name',
  OM_BACKUP_AZURE_ACCOUNT: 'Azure storage account name (or set OM_BACKUP_AZURE_CONNECTION_STRING)',
  OM_BACKUP_SSH_HOST: 'SSH/SFTP target hostname or IP address',
  OM_BACKUP_SSH_USER: 'SSH username on the backup storage host',
  OM_BACKUP_SSH_REMOTE_DIR: 'absolute remote directory path for encrypted backups',
  OM_BACKUP_SSH_PRIVATE_KEY_FILE: 'path to 0600 SSH private key file for SFTP authentication',
  OM_BACKUP_SSH_KNOWN_HOSTS_FILE: 'path to 0600 dedicated OpenSSH known_hosts file pinning the server host key',
  OM_BACKUP_SOURCE_SERVICE: 'PostgreSQL pg_service name for the database to back up',
}

function buildRunsListUrl(params: {
  pageSize: number
  cursor?: string | null
  destinationId?: string | null
}): string {
  const search = new URLSearchParams()
  search.set('pageSize', String(params.pageSize))
  if (params.cursor) search.set('cursor', params.cursor)
  if (params.destinationId) search.set('destinationId', params.destinationId)
  return `/api/backups/runs?${search.toString()}`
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
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: BACKUPS_MUTATION_CONTEXT_ID,
  })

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
  const [runNowInitialDestinationIds, setRunNowInitialDestinationIds] = React.useState<
    string[] | undefined
  >(undefined)
  const [submittingRunNow, setSubmittingRunNow] = React.useState(false)
  const [busyRunId, setBusyRunId] = React.useState<string | null>(null)
  const [selectedDestinationId, setSelectedDestinationId] = React.useState<string | null>(null)

  const selectedDestinationIdRef = React.useRef<string | null>(selectedDestinationId)
  selectedDestinationIdRef.current = selectedDestinationId
  const loadSeqRef = React.useRef(0)

  const loadAll = React.useCallback(
    async (overrideDestinationId?: string | null) => {
      const seq = ++loadSeqRef.current
      const effectiveDestFilter =
        overrideDestinationId !== undefined
          ? overrideDestinationId
          : selectedDestinationIdRef.current

      try {
        const [statusRes, runsRes, schedulesRes] = await Promise.all([
          apiCall<BackupStatusDto>('/api/backups/status'),
          apiCall<BackupRunsListDto>(
            buildRunsListUrl({ pageSize: 25, destinationId: effectiveDestFilter }),
          ),
          apiCall<BackupSchedulesResponseDto>('/api/backups/schedules'),
        ])
        if (seq !== loadSeqRef.current) return

        if (!statusRes.ok || !statusRes.result) {
          setError(t('backups.ui.errors.loadFailed', 'Failed to load backup status.'))
          return
        }

        setError(null)
        setStatus(statusRes.result)

        let resolvedActive: BackupRunDto | null = null
        const runItems = runsRes.ok && runsRes.result ? runsRes.result.items : []
        if (runsRes.ok && runsRes.result) {
          setRuns(runsRes.result.items)
          setNextCursor(runsRes.result.nextCursor)
          setHasMore(runsRes.result.hasMore)
        }

        const statusActiveRunId = statusRes.result.activeRunId
        if (statusActiveRunId) {
          const fromList = runItems.find((r) => r.id === statusActiveRunId) ?? null
          if (fromList && (fromList.status === 'running' || fromList.status === 'pending')) {
            resolvedActive = fromList
          } else {
            const activeRes = await apiCall<{ run: BackupRunDto }>(
              `/api/backups/runs/${statusActiveRunId}`,
            )
            if (seq !== loadSeqRef.current) return
            if (activeRes.ok && activeRes.result?.run) {
              const fetched = activeRes.result.run
              if (fetched.status === 'running' || fetched.status === 'pending') {
                resolvedActive = fetched
              }
            }
          }
        } else {
          resolvedActive =
            runItems.find((r) => r.status === 'running') ??
            runItems.find((r) => r.status === 'pending') ??
            null
        }
        setActiveRun(resolvedActive)

        if (schedulesRes.ok && schedulesRes.result) {
          setSchedulerAvailable(schedulesRes.result.schedulerAvailable)
          setSchedules(schedulesRes.result.schedules)
        } else {
          setSchedulerAvailable(statusRes.result.schedulerAvailable)
        }
      } catch (loadError) {
        if (seq !== loadSeqRef.current) return
        reportTelemetryError(loadError, { module: 'backups', code: 'backups.load_failed' })
        setError(t('backups.ui.errors.loadFailed', 'Failed to load backup status.'))
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [t],
  )

  const pollActiveRun = React.useCallback(
    async (runId: string) => {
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
    },
    [loadAll],
  )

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

  const activeRunId = activeRun?.id ?? status?.activeRunId ?? null
  const hasQueuedRuns = (status?.queuedRuns?.length ?? status?.queuedRunCount ?? 0) > 0
  const hasRunningVerify = runs.some((run) => run.verifyStatus === 'running' && !run.verificationStale)
  const latestRunId = runs[0]?.id
  const latestRunUpdatedAt = runs[0]?.updatedAt

  React.useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const interval =
      activeRunId || hasQueuedRuns || hasRunningVerify
        ? LIVE_REFRESH_INTERVAL_MS
        : IDLE_REFRESH_INTERVAL_MS

    const refresh = async () => {
      try {
        if (activeRunId) {
          await pollActiveRun(activeRunId)
        } else if (hasQueuedRuns || hasRunningVerify) {
          await loadAll()
        } else if (document.visibilityState === 'visible') {
          const [result, statusResult] = await Promise.all([
            apiCall<BackupRunsListDto>(
              buildRunsListUrl({ pageSize: 1, destinationId: selectedDestinationId }),
            ),
            apiCall<BackupStatusDto>('/api/backups/status'),
          ])
          if (cancelled) return
          if (statusResult.ok && statusResult.result) setStatus(statusResult.result)
          if (!result.ok || !result.result) return
          const latest = result.result.items[0]
          if (latest?.id !== latestRunId || latest?.updatedAt !== latestRunUpdatedAt) {
            await loadAll()
          }
        }
      } catch (refreshError) {
        if (!cancelled) {
          reportTelemetryError(refreshError, { module: 'backups', code: 'backups.refresh_failed' })
        }
      } finally {
        if (!cancelled) timer = setTimeout(() => void refresh(), interval)
      }
    }

    timer = setTimeout(() => void refresh(), interval)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    activeRunId,
    hasQueuedRuns,
    hasRunningVerify,
    latestRunId,
    latestRunUpdatedAt,
    loadAll,
    pollActiveRun,
    selectedDestinationId,
  ])

  const handleSelectDestinationFilter = React.useCallback(
    async (destinationId: string | null) => {
      setSelectedDestinationId(destinationId)
      selectedDestinationIdRef.current = destinationId
      await loadAll(destinationId)
    },
    [loadAll],
  )

  const handleToggleDestinationFilter = React.useCallback(
    (destinationId: string) => {
      const next = selectedDestinationIdRef.current === destinationId ? null : destinationId
      void handleSelectDestinationFilter(next)
    },
    [handleSelectDestinationFilter],
  )

  const handleLoadMore = React.useCallback(async () => {
    if (!nextCursor || loadingMore) return
    const requestedDestId = selectedDestinationIdRef.current
    setLoadingMore(true)
    try {
      const res = await apiCall<BackupRunsListDto>(
        buildRunsListUrl({
          pageSize: 25,
          cursor: nextCursor,
          destinationId: requestedDestId,
        }),
      )
      if (selectedDestinationIdRef.current !== requestedDestId) return
      if (res.ok && res.result) {
        setRuns((prev) => [...prev, ...res.result!.items])
        setNextCursor(res.result.nextCursor)
        setHasMore(res.result.hasMore)
      }
    } catch (loadMoreError) {
      if (selectedDestinationIdRef.current !== requestedDestId) return
      reportTelemetryError(loadMoreError, { module: 'backups', code: 'backups.load_more_failed' })
      flash(t('backups.ui.errors.loadFailed', 'Failed to load backup status.'), 'error')
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, nextCursor, t])

  const mutateBackup = React.useCallback(
    async ({
      action,
      runId,
      payload,
      failureMessage,
      successMessage,
    }: {
      action: BackupAction
      runId?: string
      payload?: CreateRunPayload
      failureMessage: string
      successMessage: string
    }) => {
      const method = action === 'delete' ? 'DELETE' : 'POST'
      const runPath = runId ? `/api/backups/runs/${runId}` : '/api/backups/runs'
      const path = action === 'verify' || action === 'resume' ? `${runPath}/${action}` : runPath
      let responseMessage = successMessage
      try {
        await runMutation({
          operation: async () => {
            setBusyRunId(runId ?? null)
            setSubmittingRunNow(action === 'create')
            try {
              const result = await apiCallOrThrow<{
                status?: string
                runIds?: string[]
              }>(
                path,
                {
                  method,
                  ...(method === 'POST'
                    ? {
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(payload ?? {}),
                      }
                    : {}),
                },
                { errorMessage: failureMessage },
              )
              if (action === 'delete' && result.result?.status === 'deletion_queued') {
                responseMessage = t(
                  'backups.ui.flash.deletionQueued',
                  'Backup archive deletion queued.',
                )
              } else if (action === 'create' && (result.result?.runIds?.length ?? 0) > 1) {
                responseMessage = t(
                  'backups.ui.flash.runsQueuedMulti',
                  'Encrypted backups queued for {count} destinations.',
                  { count: result.result!.runIds!.length },
                )
              }
            } finally {
              setSubmittingRunNow(false)
              setBusyRunId(null)
            }
          },
          context: {
            formId: BACKUPS_MUTATION_CONTEXT_ID,
            resourceKind: 'backups.run',
            resourceId: runId,
            operation: action === 'create' || action === 'delete' ? action : 'update',
            retryLastMutation,
          },
          mutationPayload: { ...payload, action },
          onSuccess: async () => {
            if (action === 'create') setRunNowOpen(false)
            flash(responseMessage, 'success')
            await loadAll()
          },
        })
      } catch (err) {
        const errRecord = err as Error & {
          status?: number
          code?: string
          destinationId?: string
          queuedRunIds?: string[]
          failedDestinationIds?: string[]
        }

        if (
          action === 'create' &&
          (errRecord?.status === 409 || errRecord?.code === 'backup_running')
        ) {
          const destId = errRecord.destinationId
          const destLabel =
            (destId ? status?.destinations?.find((d) => d.id === destId)?.label : null) ?? destId
          const conflictMessage = destLabel
            ? t(
                'backups.ui.errors.destinationBusy',
                'A backup is already running or queued for {destination}.',
                { destination: destLabel },
              )
            : errRecord.message || t('backups.errors.backup_running', 'Another backup is already running.')
          flash(conflictMessage, 'error')
          await loadAll()
          return
        }

        if (
          action === 'create' &&
          (errRecord?.status === 503 || errRecord?.code === 'enqueue_failed') &&
          Array.isArray(errRecord.failedDestinationIds) &&
          errRecord.failedDestinationIds.length > 0
        ) {
          const queuedCount = Array.isArray(errRecord.queuedRunIds)
            ? errRecord.queuedRunIds.length
            : 0
          const failedList = errRecord.failedDestinationIds.join(', ')
          const partialMessage =
            queuedCount > 0
              ? t(
                  'backups.ui.errors.partialEnqueueFailed',
                  'Queued {queued} backup(s), but failed to enqueue: {failed}.',
                  { queued: queuedCount, failed: failedList },
                )
              : t(
                  'backups.ui.errors.enqueueFailedDestinations',
                  'Failed to enqueue backup for: {failed}.',
                  { failed: failedList },
                )
          flash(partialMessage, 'error')
          setRunNowOpen(false)
          await loadAll()
          return
        }

        flash(err instanceof Error ? err.message : failureMessage, 'error')
      }
    },
    [loadAll, retryLastMutation, runMutation, status?.destinations, t],
  )

  const handleOpenHeaderRunNow = React.useCallback(() => {
    setRunNowInitialDestinationIds(undefined)
    setRunNowOpen(true)
  }, [])

  const handleOpenDestinationRunNow = React.useCallback((destinationId: string) => {
    setRunNowInitialDestinationIds([destinationId])
    setRunNowOpen(true)
  }, [])

  const handleConfirmRunNow = React.useCallback(
    async ({ label, destinationIds }: BackupRunNowConfirmOptions) => {
      const payload: CreateRunPayload = {}
      if (label) payload.label = label
      if (destinationIds && destinationIds.length === 1) {
        payload.destinationId = destinationIds[0]
      } else if (destinationIds && destinationIds.length > 1) {
        payload.destinationIds = destinationIds
      }
      await mutateBackup({
        action: 'create',
        payload: Object.keys(payload).length > 0 ? payload : undefined,
        failureMessage: t('backups.ui.errors.runStartFailed', 'Could not start backup.'),
        successMessage: t('backups.ui.flash.runQueued', 'Encrypted backup queued.'),
      })
    },
    [mutateBackup, t],
  )

  const handleVerify = (run: BackupRunDto) =>
    mutateBackup({
      action: 'verify',
      runId: run.id,
      failureMessage: t('backups.ui.errors.verifyFailed', 'Could not queue verification.'),
      successMessage: t('backups.ui.flash.verifyQueued', 'Offline verification queued.'),
    })

  const handleResume = (run: BackupRunDto) =>
    mutateBackup({
      action: 'resume',
      runId: run.id,
      failureMessage: t('backups.ui.errors.resumeFailed', 'Could not resume backup.'),
      successMessage: t('backups.ui.flash.resumeQueued', 'Backup resume queued.'),
    })

  const handleDownloadManifest = (run: BackupRunDto) => {
    window.open(
      `/api/backups/runs/${run.id}/manifest?download=1`,
      '_blank',
      'noopener,noreferrer',
    )
  }

  const handleDelete = async (run: BackupRunDto) => {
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

    await mutateBackup({
      action: 'delete',
      runId: run.id,
      failureMessage: t('backups.ui.errors.deleteFailed', 'Could not delete backup archive.'),
      successMessage: t('backups.ui.flash.deleted', 'Backup archive deleted.'),
    })
  }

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
  const destinations = status?.destinations ?? []
  const useMultiDestinationUi = Boolean(status?.multiDestination) || destinations.length > 1
  const useMultiScheduleUi =
    useMultiDestinationUi ||
    schedules.length > 1 ||
    schedules.some((s) => Boolean(s.destinationMissing))
  const isRunning = Boolean(activeRun || status?.activeRunId)
  const hasIdleConfiguredDestination = useMultiDestinationUi
    ? destinations.some((d) => d.configured && !d.activeRunId && !d.pendingRunId)
    : configured && !isRunning
  const canManage = status?.permissions?.canManage ?? initialPermissions?.canManage ?? false
  const canSchedule = status?.permissions?.canSchedule ?? initialPermissions?.canSchedule ?? false
  const primarySchedule = schedules[0] ?? null
  const extraSchedules = schedules.slice(1)
  const providerWarnings = status?.providerWarnings ?? []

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
            onClick={handleOpenHeaderRunNow}
            disabled={!canManage || !configured || !hasIdleConfiguredDestination}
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
                {status.missing.map((item) => {
                  const dynamicHint = status.missingHints?.find((h) => h.envVar === item)
                  const description = dynamicHint
                    ? dynamicHint.hintKey
                      ? t(dynamicHint.hintKey, dynamicHint.defaultHint)
                      : dynamicHint.defaultHint
                    : t(`backups.ui.unconfigured.items.${item}`, MISSING_ENV_HINTS[item] ?? item)
                  return (
                    <li key={item} data-testid={`backups-missing-${item}`}>
                      <code>{item}</code>
                      {' — '}
                      {description}
                    </li>
                  )
                })}
              </ul>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {providerWarnings.length > 0 ? (
        <Alert status="warning" style="lighter" data-testid="backups-provider-warnings-banner">
          <AlertTitle>
            {t('backups.ui.warnings.title', 'Configuration warnings')}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-5 text-xs">
              {providerWarnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      <BackupKpiRow status={status} loading={false} />

      {useMultiDestinationUi ? (
        <>
          <BackupDestinationsGrid
            destinations={destinations}
            schedules={schedules}
            selectedDestinationId={selectedDestinationId}
            canManage={canManage}
            globalConfigured={configured}
            onRunNowForDestination={handleOpenDestinationRunNow}
            onToggleFilterDestination={handleToggleDestinationFilter}
          />
          <BackupCustodyBar status={status} />
        </>
      ) : (
        <BackupDestinationCard status={status} />
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {useMultiScheduleUi ? (
          <BackupSchedulesPanel
            configured={configured}
            schedulerAvailable={schedulerAvailable}
            schedules={schedules}
            destinations={destinations}
            defaultDestinationId={status?.defaultDestinationId ?? null}
            canEdit={canSchedule}
            onSaved={(updated) => {
              setSchedulerAvailable(updated.schedulerAvailable)
              setSchedules(updated.schedules)
              void loadAll()
            }}
            onConflictReload={() => loadAll()}
          />
        ) : (
          <BackupScheduleCard
            configured={configured}
            schedulerAvailable={schedulerAvailable}
            schedule={primarySchedule}
            extraSchedules={extraSchedules}
            canEdit={canSchedule}
            onSaved={(updated) => {
              setSchedulerAvailable(updated.schedulerAvailable)
              setSchedules(updated.schedules)
              void loadAll()
            }}
          />
        )}

        <BackupCurrentRunCard activeRun={activeRun} queuedRuns={status?.queuedRuns} />
      </div>

      <BackupHistoryTable
        runs={runs}
        loading={false}
        hasMore={hasMore}
        loadingMore={loadingMore}
        canManage={canManage}
        busyRunId={busyRunId}
        activeProviderId={status?.target?.providerId ?? status?.destination?.providerId ?? null}
        activeTargetMode={status?.target?.mode ?? status?.destination?.mode ?? null}
        multiDestination={useMultiDestinationUi}
        destinations={destinations}
        defaultDestinationId={status?.defaultDestinationId ?? null}
        foreignArchiveCount={status?.foreignArchiveCount ?? 0}
        selectedDestinationId={selectedDestinationId}
        onSelectDestination={(destId) => void handleSelectDestinationFilter(destId)}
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
        destinations={destinations}
        initialDestinationIds={runNowInitialDestinationIds}
        multiDestination={useMultiDestinationUi}
        globalConfigured={configured}
        onConfirm={handleConfirmRunNow}
      />

      {ConfirmDialogElement}
    </div>
  )
}
