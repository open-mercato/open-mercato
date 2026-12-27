import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  BackupRun,
  type BackupEntityProgressState,
  type BackupRunProgress,
  type BackupRunStatus,
} from '../data/entities'
import { emitBackupEvent } from '../events'
import { findBackupRunForUpdate, withBackupRunUpdateLock } from './archiveLock'
import {
  BACKUP_ENGINE_VERSION,
  closeBackupConfigDrivers,
  DEFAULT_BACKUP_DESTINATION_ID,
  loadBackupIdentities,
  resolveBackupConfig,
  resolveBackupRetentionExpiresAt,
  type ResolvedBackupConfig,
  type ResolvedBackupDestination,
} from './config'
import { digestFile } from './engine/artifacts'
import { createBackup, type CreateBackupOptions } from './engine/create'
import { BackupError } from './engine/errors'
import { createPostgresSource } from './engine/postgres'
import { manifestSchema, type Manifest } from './engine/schemas'
import type { BackupSource, NativeOptions, ProgressEvent } from './engine/types'
import { backupEntityLabels } from './labels'
import { acquireSealedBackupLock, resolveBackupWorkspaceId } from './workspace'
import {
  backupTargetFingerprint,
  findDestinationByFingerprint,
  findDestinationById,
  getBackupTargetProviderId,
  isRemoteBackupTarget,
  resolveRunDestination,
  withDestinationConfig,
} from './storageTarget'
import { hasLiveBackupVerification, reserveBackupVerification } from './verifyAttempt'
import {
  BackupStorageError,
  createBackupArtifactStorage,
  isRemoteBackupStorage,
  listLocalArtifactFiles,
  type BackupArtifactStorage,
} from './storage'
import { BUILTIN_DIRECTORY_PROVIDER_ID, BUILTIN_S3_PROVIDER_ID } from './storageHost'

const logger = createLogger('backups').child({ component: 'runService' })

export const BACKUPS_RUN_QUEUE = 'backups-run'
export const BACKUPS_VERIFY_QUEUE = 'backups-verify'
export const BACKUPS_RETENTION_QUEUE = 'backups-retention'

export interface BackupRunJobPayload {
  runId?: string
  deletionId?: string
  trigger?: 'manual' | 'schedule'
  scheduleId?: string | null
  destinationId?: string | null
  label?: string | null
  _idempotencyKey?: string
  resume?: boolean
  resumeRequestedAt?: string
  verifyAfter?: boolean
  progressJobId?: string | null
  tenantId?: string | null
  userId?: string | null
}

export interface BackupVerifyJobPayload {
  runId: string
  attemptId?: string
  tenantId?: string | null
  userId?: string | null
}

export interface BackupRetentionJobPayload {
  trigger?: 'schedule' | 'manual'
}

export class BackupQueueDeferredError extends Error {
  readonly code = 'backup_queue_deferred'
  readonly retryable = true

  constructor(
    readonly reason: 'busy' | 'fifo',
    readonly runId: string,
    readonly activeRunId?: string | null,
  ) {
    super(
      reason === 'busy'
        ? `Backup run ${runId} deferred while ${activeRunId ?? 'another run'} is executing.`
        : `Backup run ${runId} deferred behind earlier FIFO run ${activeRunId ?? 'unknown'}.`,
    )
    this.name = 'BackupQueueDeferredError'
  }
}

export interface ProgressServiceLike {
  createJob(
    input: {
      jobType: string
      name: string
      description?: string
      totalCount?: number
      cancellable?: boolean
      meta?: Record<string, unknown>
    },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<{ id: string }>
  startJob(jobId: string, ctx: { tenantId: string; organizationId?: string | null; userId?: string | null }): Promise<unknown>
  updateProgress(
    jobId: string,
    input: { processedCount?: number; totalCount?: number; progressPercent?: number; etaSeconds?: number | null },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<unknown>
  completeJob(
    jobId: string,
    input: { resultSummary?: Record<string, unknown> },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<unknown>
  failJob(
    jobId: string,
    input: { errorMessage: string; errorStack?: string },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<unknown>
  touchJobHeartbeat?(
    jobId: string,
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<void>
}

export interface NotificationServiceLike {
  create?(
    input: {
      recipientUserId: string
      type: string
      titleKey: string
      bodyKey: string
      bodyVariables: Record<string, string>
      severity?: 'info' | 'warning' | 'error' | 'success'
      linkHref?: string
      sourceModule?: string
      sourceEntityType?: string
      sourceEntityId?: string
    },
    ctx: { tenantId: string; organizationId?: string | null },
  ): Promise<unknown>
}

export type BackupSourceFactory = (options: NativeOptions) => BackupSource

export interface ExecuteBackupRunOverrides {
  deliveryJobId?: string
  env?: NodeJS.ProcessEnv
  sourceFactory?: BackupSourceFactory
  storage?: BackupArtifactStorage
  signal?: AbortSignal
  enqueueRun?: (payload: BackupRunJobPayload) => Promise<void>
  enqueueVerify?: (payload: BackupVerifyJobPayload) => Promise<void>
  throwOnDeferred?: boolean
  now?: Date
}

let runQueue: Queue<BackupRunJobPayload> | null = null
let verifyQueue: Queue<BackupVerifyJobPayload> | null = null
let retentionQueue: Queue<BackupRetentionJobPayload> | null = null
let fallbackEnqueueSequence = 0n

export function getBackupsRunQueue(): Queue<BackupRunJobPayload> {
  runQueue ??= createModuleQueue<BackupRunJobPayload>(BACKUPS_RUN_QUEUE, { concurrency: 1 })
  return runQueue
}

export function getBackupsVerifyQueue(): Queue<BackupVerifyJobPayload> {
  verifyQueue ??= createModuleQueue<BackupVerifyJobPayload>(BACKUPS_VERIFY_QUEUE, { concurrency: 1 })
  return verifyQueue
}

export function getBackupsRetentionQueue(): Queue<BackupRetentionJobPayload> {
  retentionQueue ??= createModuleQueue<BackupRetentionJobPayload>(BACKUPS_RETENTION_QUEUE, { concurrency: 1 })
  return retentionQueue
}

export async function enqueueBackupRun(payload: BackupRunJobPayload): Promise<void> {
  await getBackupsRunQueue().enqueue(payload, { jobType: payload.deletionId ? 'backups.run.delete' : 'backups.run' })
}

export async function kickNextPendingFifoBackupRun(
  container: AppContainer,
  em: EntityManager,
  config: Pick<ResolvedBackupConfig, 'heartbeatStaleMs'>,
  options: {
    enqueueRun?: (payload: BackupRunJobPayload) => Promise<void>
    now?: Date
  } = {},
): Promise<string | null> {
  try {
    const nextRun = await withBackupSingleFlightLock(em, async (tx) => {
      const state = await reconcileAndInspectQueueState(tx, config.heartbeatStaleMs, options.now ?? new Date(), {
        useExistingManager: true,
      })
      if (state.liveRunning) return null
      return state.pendingQueue[0] ?? null
    })
    if (!nextRun) return null

    let verifyAfter = nextRun.executionContext?.verifyAfter ?? false
    if (!nextRun.executionContext && nextRun.scheduleId && typeof container.hasRegistration === 'function' && container.hasRegistration('schedulerService')) {
      try {
        const scheduler = container.resolve<{
          findByModule?: (mod: string, limit?: number) => Promise<Array<{ id: string; targetPayload?: Record<string, unknown> | null }>>
        }>('schedulerService')
        if (scheduler && typeof scheduler.findByModule === 'function') {
          const jobs = await scheduler.findByModule('backups', 100)
          const matched = jobs.find((job) => job.id === nextRun.scheduleId)
          verifyAfter = matched?.targetPayload?.verifyAfter === true
        }
      } catch (error) {
        reportTelemetryError(error, {
          module: 'backups',
          code: 'backups.fifo_schedule_lookup_failed',
          attributes: { runId: nextRun.id, scheduleId: nextRun.scheduleId },
        })
        verifyAfter = false
      }
    }

    const isPendingResume = Boolean(nextRun.engineBackupId && nextRun.resumable)
    const kickPayload: BackupRunJobPayload = {
      runId: nextRun.id,
      trigger: nextRun.trigger === 'schedule' ? 'schedule' : 'manual',
      scheduleId: nextRun.scheduleId ?? null,
      destinationId: nextRun.storageDestinationId ?? null,
      label: nextRun.label ?? null,
      tenantId: nextRun.executionContext?.tenantId ?? null,
      userId: nextRun.triggeredByUserId ?? null,
      verifyAfter,
      ...(isPendingResume
        ? {
            resume: true,
            resumeRequestedAt: nextRun.lastHeartbeatAt?.toISOString(),
          }
        : {}),
    }

    await (options.enqueueRun ?? enqueueBackupRun)(kickPayload)
    logger.info('Kicked next pending FIFO backup run', {
      runId: nextRun.id,
      destinationId: nextRun.storageDestinationId ?? null,
      enqueueSequence:
        nextRun.enqueueSequence !== null && nextRun.enqueueSequence !== undefined
          ? String(nextRun.enqueueSequence)
          : null,
    })
    return nextRun.id
  } catch (error) {
    logger.warn('Failed to kick next pending FIFO backup run', { err: error })
    reportTelemetryError(error, { module: 'backups', code: 'backups.fifo_kick_failed' })
    return null
  }
}

export async function enqueueBackupVerify(payload: BackupVerifyJobPayload): Promise<void> {
  await getBackupsVerifyQueue().enqueue(payload, { jobType: 'backups.verify' })
}

export async function enqueueBackupRetention(payload: BackupRetentionJobPayload = {}): Promise<void> {
  await getBackupsRetentionQueue().enqueue(payload, { jobType: 'backups.retention' })
}

export function resolveEngineOutputDir(config: ResolvedBackupConfig): string {
  if (!config.target || !config.workspaceDir) {
    throw new BackupError('BACKUP_NOT_CONFIGURED', 3)
  }
  if (config.target.kind === 'directory' && 'outputDir' in config.target) {
    return config.target.outputDir
  }
  return join(config.workspaceDir, 'staging')
}

const BACKUP_SINGLE_FLIGHT_LOCK_KEY = 'backups:single-flight'

export async function withBackupSingleFlightLock<T>(
  em: EntityManager,
  fn: (tx: EntityManager) => Promise<T>,
): Promise<T> {
  if (typeof em.transactional === 'function') {
    return em.transactional(async (tx) => {
      if (typeof tx.execute === 'function') {
        await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [BACKUP_SINGLE_FLIGHT_LOCK_KEY])
      }
      return fn(tx)
    })
  }
  return fn(em.fork())
}

/**
 * Allocates a strictly monotonic FIFO enqueue sequence under `BACKUP_SINGLE_FLIGHT_LOCK_KEY`.
 * Uses PostgreSQL sequence `backup_runs_enqueue_sequence_seq` when present, falling back to
 * an advisory-locked `max(enqueue_sequence) + 1` or in-memory counter for unit test doubles.
 */
export async function allocateBackupEnqueueSequence(tx: EntityManager): Promise<string> {
  if (typeof tx.execute === 'function') {
    const rows = (await tx.execute(
      `select case
         when to_regclass('backup_runs_enqueue_sequence_seq') is not null
         then nextval(to_regclass('backup_runs_enqueue_sequence_seq'))::text
         else (coalesce((select max(enqueue_sequence) from backup_runs), 0) + 1)::text
       end as seq`,
    )) as Array<{ seq?: string | number }> | undefined
    const seq = rows?.[0]?.seq
    if (seq !== undefined && seq !== null && /^\d+$/.test(String(seq))) {
      return String(seq)
    }
  }
  fallbackEnqueueSequence += 1n
  return fallbackEnqueueSequence.toString()
}

export async function allocateBackupEnqueueSequences(tx: EntityManager, count: number): Promise<string[]> {
  if (count <= 0) return []
  if (count === 1) return [await allocateBackupEnqueueSequence(tx)]
  if (typeof tx.execute === 'function') {
    const rows = (await tx.execute(
      `select case
         when to_regclass('backup_runs_enqueue_sequence_seq') is not null
         then nextval(to_regclass('backup_runs_enqueue_sequence_seq'))::text
         else (coalesce((select max(enqueue_sequence) from backup_runs), 0) + gs)::text
       end as seq
       from generate_series(1, ?) as gs
       order by gs asc`,
      [count],
    )) as Array<{ seq?: string | number }> | undefined
    if (
      Array.isArray(rows) &&
      rows.length === count &&
      rows.every((row) => row.seq !== undefined && row.seq !== null && /^\d+$/.test(String(row.seq)))
    ) {
      return rows.map((row) => String(row.seq))
    }
  }
  const sequences: string[] = []
  for (let i = 0; i < count; i += 1) {
    fallbackEnqueueSequence += 1n
    sequences.push(fallbackEnqueueSequence.toString())
  }
  return sequences
}

export function comparePendingRunsFifo(left: BackupRun, right: BackupRun): number {
  const leftSeq = left.enqueueSequence !== null && left.enqueueSequence !== undefined && /^\d+$/.test(String(left.enqueueSequence))
    ? BigInt(String(left.enqueueSequence))
    : null
  const rightSeq = right.enqueueSequence !== null && right.enqueueSequence !== undefined && /^\d+$/.test(String(right.enqueueSequence))
    ? BigInt(String(right.enqueueSequence))
    : null
  if (leftSeq !== null && rightSeq !== null && leftSeq !== rightSeq) {
    return leftSeq < rightSeq ? -1 : 1
  }
  if (leftSeq !== null && rightSeq === null) return -1
  if (leftSeq === null && rightSeq !== null) return 1
  const createdDiff = left.createdAt.getTime() - right.createdAt.getTime()
  if (createdDiff !== 0) return createdDiff
  return left.id.localeCompare(right.id)
}

export function runMatchesDestination(
  run: Pick<BackupRun, 'storageTargetFingerprint' | 'storageDestinationId'>,
  destination: Pick<ResolvedBackupDestination, 'id' | 'fingerprint' | 'isDefault'>,
): boolean {
  if (run.storageTargetFingerprint && destination.fingerprint) {
    return run.storageTargetFingerprint === destination.fingerprint
  }
  if (run.storageDestinationId) {
    return run.storageDestinationId === destination.id
  }
  return destination.isDefault
}

export function findActiveRunForDestination(
  activeRuns: readonly BackupRun[],
  destination: Pick<ResolvedBackupDestination, 'id' | 'fingerprint' | 'isDefault'>,
): BackupRun | null {
  return activeRuns.find((run) => runMatchesDestination(run, destination)) ?? null
}

function buildEventAudience(payload: {
  tenantId?: string | null
  userId?: string | null
}): Record<string, string> {
  return payload.tenantId && payload.userId
    ? { tenantId: payload.tenantId, recipientUserId: payload.userId }
    : {}
}

function ignoreMissingWorkspacePath(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null
  reportTelemetryError(error, { module: 'backups', code: 'backups.workspace_probe_failed' })
  return null
}

export async function hasLocalWorkspaceForRun(
  config: ResolvedBackupConfig,
  run: Pick<BackupRun, 'engineBackupId' | 'resumable'>,
): Promise<{ available: boolean; mode: 'partial' | 'upload-only' | 'none' }> {
  if (!run.resumable || !run.engineBackupId || !config.target || !config.workspaceDir) {
    return { available: false, mode: 'none' }
  }
  const outputDir = resolveEngineOutputDir(config)
  const partialDir = join(outputDir, `.${run.engineBackupId}.partial`)
  const identityFile = join(config.workspaceDir, `${run.engineBackupId}.identity`)
  const [partialInfo, identityInfo] = await Promise.all([
    lstat(partialDir).catch(ignoreMissingWorkspacePath),
    lstat(identityFile).catch(ignoreMissingWorkspacePath),
  ])
  if (partialInfo?.isDirectory() && identityInfo?.isFile()) {
    return { available: true, mode: 'partial' }
  }
  if (isRemoteBackupTarget(config.target)) {
    const sealedManifest = join(outputDir, run.engineBackupId, 'manifest.json')
    const sealedInfo = await lstat(sealedManifest).catch(ignoreMissingWorkspacePath)
    if (sealedInfo?.isFile()) {
      return { available: true, mode: 'upload-only' }
    }
  }
  return { available: false, mode: 'none' }
}

export function getResumeWorkspaceHint(config: ResolvedBackupConfig, run: BackupRun) {
  if (run.deletionClaim) {
    return Promise.resolve({ available: false, mode: 'none' as const })
  }
  const matchedDest = resolveRunDestination(config, run)
  if (!matchedDest || !matchedDest.target || !matchedDest.fingerprint) {
    return Promise.resolve({ available: false, mode: 'none' as const })
  }
  if (run.storageTargetFingerprint && run.storageTargetFingerprint !== matchedDest.fingerprint) {
    return Promise.resolve({ available: false, mode: 'none' as const })
  }
  const destConfig = withDestinationConfig(config, matchedDest)
  if (run.recoveryWorkspace && run.resumable && run.engineBackupId && destConfig.configured) {
    return Promise.resolve({ available: true, mode: run.recoveryWorkspace.mode })
  }
  return hasLocalWorkspaceForRun(destConfig, run)
}

export async function claimBackupResume(em: EntityManager, runId: string, config: ResolvedBackupConfig) {
  return withBackupSingleFlightLock(em, async (tx) => {
    const now = new Date()
    const queueState = await reconcileAndInspectQueueState(tx, config.heartbeatStaleMs, now, {
      useExistingManager: true,
    })
    const candidate = await tx.findOne(BackupRun, { id: runId })
    if (!candidate) {
      return { kind: 'not_found' as const }
    }
    const canResume = (run: BackupRun) =>
      !run.deletionClaim && run.resumable && (run.status === 'failed' || run.status === 'interrupted')
    if (!canResume(candidate)) {
      return { kind: 'not_resumable' as const }
    }
    const run = await findBackupRunForUpdate(tx, runId)
    if (!run) {
      return { kind: 'not_found' as const }
    }
    if (!canResume(run)) {
      return { kind: 'not_resumable' as const }
    }
    const matchedDest = resolveRunDestination(config, run)
    if (!matchedDest || !matchedDest.configured || !matchedDest.target) {
      return { kind: 'workspace_unavailable' as const }
    }

    // Per-destination duplicate check: a resume MAY join the queue while a DIFFERENT destination is running
    const allLiveRuns = [
      ...(queueState.liveRunning ? [queueState.liveRunning] : []),
      ...queueState.pendingQueue,
    ]
    const sameDestActive = findActiveRunForDestination(allLiveRuns, matchedDest)
    if (sameDestActive) {
      return { kind: 'running' as const, activeRunId: sameDestActive.id, destinationId: matchedDest.id }
    }

    const workspace = await getResumeWorkspaceHint(config, run)
    if (!workspace.available) {
      return { kind: 'workspace_unavailable' as const }
    }
    const previousStatus = run.status
    const previousErrorCode = run.errorCode
    const previousEnqueueSequence = run.enqueueSequence ?? null
    const enqueueSequence = await allocateBackupEnqueueSequence(tx)
    run.status = 'pending'
    run.enqueueSequence = enqueueSequence
    run.storageDestinationId ??= matchedDest.id
    run.errorCode = null
    run.lastHeartbeatAt = now
    await tx.flush()
    return {
      kind: 'claimed' as const,
      runId: run.id,
      destinationId: matchedDest.id,
      mode: workspace.mode,
      previousStatus,
      previousErrorCode,
      previousEnqueueSequence,
      resumeRequestedAt: run.lastHeartbeatAt.toISOString(),
    }
  })
}

function reportBackupSideEffect(code: string, runId: string) {
  return (error: unknown) => {
    logger.warn('Backup side effect failed', { code, runId, err: error })
    reportTelemetryError(error, { module: 'backups', code: `backups.${code}`, attributes: { runId } })
  }
}

export interface ReconciledBackupQueueState {
  liveRunning: BackupRun | null
  pendingQueue: BackupRun[]
  staleInterrupted: BackupRun[]
}

export async function reconcileAndInspectQueueState(
  em: EntityManager,
  heartbeatStaleMs: number,
  now: Date = new Date(),
  options: { useExistingManager?: boolean; deliveredRunId?: string } = {},
): Promise<ReconciledBackupQueueState> {
  if (!options.useExistingManager) {
    return withBackupSingleFlightLock(em, (tx) =>
      reconcileAndInspectQueueState(tx, heartbeatStaleMs, now, { ...options, useExistingManager: true }),
    )
  }
  const fork = em
  const activeRuns = await fork.find(
    BackupRun,
    { status: { $in: ['pending', 'running'] } },
    { orderBy: { createdAt: 'asc' } },
  )

  const staleCutoff = now.getTime() - heartbeatStaleMs
  const staleInterrupted: BackupRun[] = []
  const liveRunningRuns: BackupRun[] = []
  const rawPendingRuns: BackupRun[] = []

  // Pass 1: Reconcile stale running runs first
  for (const activeRun of activeRuns) {
    if (activeRun.status === 'running') {
      const refTime = (activeRun.lastHeartbeatAt ?? activeRun.startedAt ?? activeRun.createdAt).getTime()
      const candidate = refTime < staleCutoff
        ? await findBackupRunForUpdate(fork, activeRun.id)
        : activeRun
      if (!candidate || candidate.status !== 'running') continue
      const candidateRefTime = (candidate.lastHeartbeatAt ?? candidate.startedAt ?? candidate.createdAt).getTime()
      if (candidateRefTime < staleCutoff) {
        candidate.status = 'interrupted'
        candidate.resumable = true
        candidate.finishedAt = now
        candidate.errorCode = 'heartbeat_timeout'
        staleInterrupted.push(candidate)
        continue
      }
      liveRunningRuns.push(candidate)
    } else if (activeRun.status === 'pending') {
      rawPendingRuns.push(activeRun)
    }
  }

  rawPendingRuns.sort(comparePendingRunsFifo)

  // Pass 2: Reconcile pending runs in strict FIFO order.
  // Pending runs are PRESERVED while ANY run has a live running heartbeat or while an earlier pending run is live.
  const pendingQueue: BackupRun[] = []
  if (liveRunningRuns.length > 0) {
    pendingQueue.push(...rawPendingRuns)
  } else if (rawPendingRuns.length > 0) {
    let lastFinishedTime = staleInterrupted.length > 0 ? now.getTime() : 0
    if (lastFinishedTime === 0) {
      const recentFinished = await fork.find(
        BackupRun,
        { status: { $in: ['completed', 'failed', 'interrupted'] } },
        { orderBy: [{ finishedAt: 'desc' }], limit: 5 },
      )
      for (const finished of recentFinished) {
        if (finished.finishedAt) {
          const ts = finished.finishedAt.getTime()
          if (ts > lastFinishedTime) lastFinishedTime = ts
        }
      }
    }

    let headFound = false
    for (const pendingRun of rawPendingRuns) {
      if (headFound) {
        // Behind a live FIFO head -> waiting legitimately on FIFO contention
        pendingQueue.push(pendingRun)
        continue
      }
      const refTime = Math.max((pendingRun.lastHeartbeatAt ?? pendingRun.createdAt).getTime(), lastFinishedTime)
      if (pendingRun.enqueueSequence == null && pendingRun.id !== options.deliveredRunId && refTime < staleCutoff) {
        const candidate = await findBackupRunForUpdate(fork, pendingRun.id)
        if (!candidate || candidate.status !== 'pending') continue
        const candidateRef = Math.max((candidate.lastHeartbeatAt ?? candidate.createdAt).getTime(), lastFinishedTime)
        if (candidateRef < staleCutoff) {
          candidate.status = 'interrupted'
          candidate.resumable = Boolean(candidate.engineBackupId)
          candidate.finishedAt = now
          candidate.errorCode = 'worker_timeout'
          staleInterrupted.push(candidate)
          continue
        }
        headFound = true
        pendingQueue.push(candidate)
      } else {
        headFound = true
        pendingQueue.push(pendingRun)
      }
    }
  }

  if (staleInterrupted.length > 0) {
    await fork.flush()
    for (const stale of staleInterrupted) {
      await emitBackupEvent('backups.run.interrupted', {
        runId: stale.id,
        status: stale.status,
        resumable: stale.resumable,
        errorCode: stale.errorCode,
      }).catch(reportBackupSideEffect('interrupted_event_failed', stale.id))
    }
  }

  return {
    liveRunning: liveRunningRuns[0] ?? null,
    pendingQueue,
    staleInterrupted,
  }
}

export async function reconcileStaleAndFindActiveRun(
  em: EntityManager,
  heartbeatStaleMs: number,
  now: Date = new Date(),
  excludeRunId?: string,
  options: { useExistingManager?: boolean } = {},
): Promise<BackupRun | null> {
  const state = await reconcileAndInspectQueueState(em, heartbeatStaleMs, now, options)
  if (state.liveRunning && state.liveRunning.id !== excludeRunId) {
    return state.liveRunning
  }
  const firstPending = state.pendingQueue.find((run) => run.id !== excludeRunId) ?? null
  return firstPending
}

export function mapBackupErrorCode(error: unknown, aborted: boolean): { code: string; resumable: boolean } {
  if (aborted) {
    return { code: 'interrupted', resumable: true }
  }
  if (error instanceof BackupStorageError) {
    return { code: error.code, resumable: error.code === 'upload_failed' }
  }
  if (error instanceof BackupError) {
    if (error.code === 'BACKUP_CHUNK_UPLOAD_FAILED') {
      return { code: 'upload_failed', resumable: true }
    }
    if (error.code === 'BACKUP_DISK_RESERVE' || error.code === 'BACKUP_OUTPUT_LIMIT') {
      return { code: 'workspace_full', resumable: true }
    }
    if (error.code === 'BACKUP_ABORTED') {
      return { code: 'interrupted', resumable: true }
    }
    return { code: error.code.toLowerCase(), resumable: error.resumable }
  }
  const errno = (error as NodeJS.ErrnoException | null)?.code
  if (errno === 'ENOSPC') {
    return { code: 'workspace_full', resumable: true }
  }
  return { code: 'backup_failed', resumable: false }
}

function safePercent(done: bigint, total: bigint): number {
  if (total <= 0n) return 0
  if (done >= total) return 100
  return Number((done * 100n) / total)
}

export class BackupProgressTracker {
  private phase = 'preparing'
  private entitiesTotal = 0
  private entitiesDone = 0
  private overallRowsDone = '0'
  private overallRowsTotal = '0'
  private overallRowsTotalExact = false
  private bytesDone = '0'
  private chunksDone = 0
  private uploadedChunks = 0
  private readonly runningMap = new Map<string, BackupEntityProgressState>()
  private readonly completedRecent: BackupEntityProgressState[] = []
  private readonly failedList: BackupEntityProgressState[] = []
  private lastFlushedAt = 0
  private dirty = false

  constructor(private readonly throttleMs: number) {}

  recordUploadedChunk(count = 1): void {
    this.uploadedChunks += count
    this.dirty = true
  }

  apply(event: ProgressEvent): { snapshot: BackupRunProgress; shouldFlush: boolean } {
    const now = Date.now()
    if (event.phase) this.phase = event.phase
    if (event.entitiesTotal !== undefined) this.entitiesTotal = event.entitiesTotal
    if (event.entitiesDone !== undefined) this.entitiesDone = event.entitiesDone
    if (event.overallRowsDone !== undefined) this.overallRowsDone = event.overallRowsDone
    if (event.overallRowsTotal !== undefined) this.overallRowsTotal = event.overallRowsTotal
    if (event.overallRowsTotalExact !== undefined) this.overallRowsTotalExact = event.overallRowsTotalExact
    if (event.bytesDone !== undefined) this.bytesDone = event.bytesDone
    if (event.chunksDone !== undefined) this.chunksDone = event.chunksDone

    const key = event.entityKey ?? event.entity
    if (key && event.type === 'entity.progress') {
      const doneBig = BigInt(event.rowsDone || '0')
      const totalBig = BigInt(event.rowsTotal || '0')
      this.runningMap.set(key, {
        entityKey: key,
        label: event.entity ?? key,
        status: 'running',
        rowsDone: event.rowsDone,
        rowsTotal: event.rowsTotal,
        rowsTotalExact: event.rowsTotalExact,
        bytesDone: event.bytesDone,
        chunksDone: event.chunksDone,
        percent: safePercent(doneBig, totalBig),
        updatedAt: event.at,
      })
    } else if (key && event.type === 'entity.done') {
      this.runningMap.delete(key)
      const entry: BackupEntityProgressState = {
        entityKey: key,
        label: event.entity ?? key,
        status: 'done',
        rowsDone: event.rowsDone,
        rowsTotal: event.rowsTotal,
        rowsTotalExact: true,
        bytesDone: event.bytesDone,
        chunksDone: event.chunksDone,
        percent: 100,
        updatedAt: event.at,
      }
      this.completedRecent.unshift(entry)
      if (this.completedRecent.length > 3) {
        this.completedRecent.length = 3
      }
    } else if (key && event.type === 'entity.failed') {
      this.runningMap.delete(key)
      this.failedList.push({
        entityKey: key,
        label: event.entity ?? key,
        status: 'failed',
        rowsDone: event.rowsDone,
        rowsTotal: event.rowsTotal,
        rowsTotalExact: event.rowsTotalExact,
        bytesDone: event.bytesDone,
        chunksDone: event.chunksDone,
        percent: 0,
        updatedAt: event.at,
      })
    }

    this.dirty = true
    const forceFlush =
      event.type === 'run.started' ||
      event.type === 'run.finished' ||
      event.type === 'entity.failed'
    const shouldFlush = forceFlush || now - this.lastFlushedAt >= this.throttleMs
    if (shouldFlush) {
      this.lastFlushedAt = now
      this.dirty = false
    }
    return { snapshot: this.snapshot(event.type === 'run.finished'), shouldFlush }
  }

  snapshot(finished = false): BackupRunProgress {
    let percent = 0
    if (finished) {
      percent = 100
    } else if (this.entitiesTotal > 0) {
      const entityPct = Math.round((this.entitiesDone / this.entitiesTotal) * 100)
      const rowsTotal = BigInt(this.overallRowsTotal || '0')
      const rowsDone = BigInt(this.overallRowsDone || '0')
      percent = rowsTotal > 0n ? safePercent(rowsDone, rowsTotal) : entityPct
      if (percent >= 100) percent = 99
    }

    const runningEntities = Array.from(this.runningMap.values())
    const entitiesQueued = Math.max(
      0,
      this.entitiesTotal - this.entitiesDone - runningEntities.length - this.failedList.length,
    )

    return {
      phase: finished ? 'completed' : this.phase,
      percent,
      entitiesTotal: this.entitiesTotal,
      entitiesDone: this.entitiesDone,
      entitiesQueued,
      overallRowsDone: this.overallRowsDone,
      overallRowsTotal: this.overallRowsTotal,
      overallRowsTotalExact: this.overallRowsTotalExact,
      bytesDone: this.bytesDone,
      chunksDone: this.chunksDone,
      runningEntities,
      recentCompleted: [...this.completedRecent],
      failedEntities: [...this.failedList],
      uploadedChunks: this.uploadedChunks,
      updatedAt: new Date().toISOString(),
    }
  }

  get isDirty(): boolean {
    return this.dirty
  }
}

async function uploadRemainingFiles(params: {
  storage: BackupArtifactStorage
  storagePrefix: string
  localDir: string
  legacyManifest?: Manifest
  tracker: BackupProgressTracker
  signal?: AbortSignal
}): Promise<void> {
  const files = await listLocalArtifactFiles(params.localDir)
  const chunks = params.legacyManifest
    ? files.filter((path) => path.endsWith('.chunk') && (path.startsWith('data/') || path.startsWith('schema/')))
    : []
  const indexPath = files.find((path) => path === 'index.age')
  if (!indexPath) throw new BackupError('BACKUP_SEAL_INTEGRITY_FAILED', 4)
  if (params.legacyManifest) {
    let cipherBytes = 0n
    for (const path of chunks) {
      const file = await lstat(join(params.localDir, path))
      cipherBytes += BigInt(file.size)
    }
    const index = await digestFile(join(params.localDir, indexPath), params.signal)
    if (
      chunks.length !== params.legacyManifest.chunkCount ||
      String(cipherBytes) !== params.legacyManifest.totalCipherBytes ||
      indexPath !== params.legacyManifest.index.path ||
      index.sha256 !== params.legacyManifest.index.sha256 ||
      String(index.bytes) !== params.legacyManifest.index.sizeBytes
    ) {
      throw new BackupError('BACKUP_SEAL_INTEGRITY_FAILED', 4)
    }
  }
  const metadataFiles = files.includes('summary.json') ? ['summary.json', indexPath] : [indexPath]
  for (const relPath of [...chunks, ...metadataFiles, 'manifest.json']) {
    const localPath = join(params.localDir, relPath)
    await params.storage.uploadFile(params.storagePrefix, relPath, localPath, params.signal)
    if (relPath.endsWith('.chunk')) {
      params.tracker.recordUploadedChunk(1)
    }
  }
}

async function notifyManualOutcome(
  container: AppContainer,
  params: {
    userId: string | null | undefined
    tenantId: string | null | undefined
    runId: string
    succeeded: boolean
    errorCode?: string | null
  },
): Promise<void> {
  if (!params.userId || !params.tenantId) return
  try {
    const notificationService = tryResolve<NotificationServiceLike>(container, 'notificationService')
    if (!notificationService?.create) return
    await notificationService.create(
      {
        recipientUserId: params.userId,
        type: params.succeeded ? 'backups.run.completed' : 'backups.run.failed',
        titleKey: params.succeeded ? 'backups.notifications.completed.title' : 'backups.notifications.failed.title',
        bodyKey: 'backups.notifications.body',
        bodyVariables: { runId: params.runId },
        severity: params.succeeded ? 'success' : 'error',
        linkHref: '/backend/config/backups',
        sourceModule: 'backups',
        sourceEntityType: 'backup_run',
        sourceEntityId: params.runId,
      },
      { tenantId: params.tenantId, organizationId: null },
    )
  } catch (error) {
    reportBackupSideEffect('notification_failed', params.runId)(error)
  }
}

function resolveSafeBackupEntityLabels(runId: string): Record<string, string> {
  try {
    return backupEntityLabels()
  } catch (error) {
    reportBackupSideEffect('entity_label_discovery_failed', runId)(error)
    return {}
  }
}

export async function executeBackupRun(
  container: AppContainer,
  payload: BackupRunJobPayload,
  overrides: ExecuteBackupRunOverrides = {},
): Promise<{
  status: 'completed' | 'failed' | 'interrupted' | 'skipped' | 'deferred'
  runId: string | null
  reason?: 'busy' | 'fifo'
  activeRunId?: string | null
}> {
  const em = container.resolve<EntityManager>('em')
  const config = await resolveBackupConfig(overrides.env ?? process.env)
  let shouldKickNextFifo = false

  try {
    const scheduled = !payload.runId && (payload.trigger ?? 'schedule') === 'schedule'
    const schedulerKey = typeof payload._idempotencyKey === 'string' && payload._idempotencyKey.length > 0
      ? payload._idempotencyKey
      : null
    const deliveryIdentity = schedulerKey
      ? `scheduler:${schedulerKey}`
      : overrides.deliveryJobId ? `queue:${overrides.deliveryJobId}` : null
    const scheduleDeliveryKey = scheduled && deliveryIdentity
      ? createHash('sha256').update(deliveryIdentity).digest('hex')
      : null

    const claimResult = await withBackupSingleFlightLock(em, async (tx) => {
      const now = overrides.now ?? new Date()
      const deliveredRun = scheduleDeliveryKey
        ? await tx.findOne(BackupRun, { scheduleDeliveryKey })
        : payload.runId
          ? await tx.findOne(BackupRun, { id: payload.runId })
          : null
      const isCurrentDelivery = deliveredRun?.status === 'pending' &&
        Boolean(payload.resume) === Boolean(deliveredRun.engineBackupId && deliveredRun.resumable) &&
        (!payload.resumeRequestedAt || payload.resumeRequestedAt === deliveredRun.lastHeartbeatAt?.toISOString())
      const queueState = await reconcileAndInspectQueueState(tx, config.heartbeatStaleMs, now, {
        useExistingManager: true,
        deliveredRunId: isCurrentDelivery ? deliveredRun.id : undefined,
      })

      let targetRow: BackupRun | null = null

      if (scheduled) {
        if (scheduleDeliveryKey) {
          const previous = deliveredRun
          if (previous) {
            if (previous.status === 'pending') {
              // Reuse admitted pending row & its persisted FIFO enqueue sequence on retry/redelivery
              targetRow = previous
              if (!queueState.pendingQueue.some((row) => row.id === previous.id)) {
                queueState.pendingQueue.push(previous)
                queueState.pendingQueue.sort(comparePendingRunsFifo)
              }
            } else {
              const status =
                previous.status === 'completed' || previous.status === 'failed' || previous.status === 'interrupted'
                  ? previous.status
                  : ('skipped' as const)
              return { kind: 'schedule_replay' as const, runId: previous.id, status }
            }
          }
        }

        if (!targetRow) {
          const requestedDestId = payload.destinationId?.trim() || config.defaultDestinationId || DEFAULT_BACKUP_DESTINATION_ID
          const dest = findDestinationById(config, requestedDestId)
          if (!dest || !dest.configured || !dest.target || !config.configured) {
            return { kind: 'unconfigured' as const, destinationId: requestedDestId }
          }

          // Reject duplicate active/pending run for the SAME destination
          const liveForSameDest = findActiveRunForDestination(
            [...(queueState.liveRunning ? [queueState.liveRunning] : []), ...queueState.pendingQueue],
            dest,
          )
          if (liveForSameDest) {
            return { kind: 'skipped' as const, activeRunId: liveForSameDest.id }
          }

          const enqueueSequence = await allocateBackupEnqueueSequence(tx)
          const admitted = tx.create(BackupRun, {
            status: 'pending',
            trigger: 'schedule',
            scheduleId: payload.scheduleId ?? null,
            scheduleDeliveryKey,
            executionContext: { tenantId: payload.tenantId ?? null, verifyAfter: payload.verifyAfter === true },
            triggeredByUserId: payload.userId ?? null,
            label: payload.label ?? null,
            storageDestinationId: dest.id,
            storageTargetFingerprint: dest.fingerprint,
            storageProviderId: dest.providerId,
            enqueueSequence,
            recipientSetFingerprint: config.recipientSetFingerprint,
            resumable: false,
            verifyStatus: 'none',
          })
          tx.persist(admitted)
          await tx.flush()
          targetRow = admitted
          queueState.pendingQueue.push(admitted)
          queueState.pendingQueue.sort(comparePendingRunsFifo)
        }
      } else {
        const existing = deliveredRun
        if (payload.runId && !existing) {
          return { kind: 'missing' as const }
        }
        if (existing && (existing.status !== 'pending' || existing.deletionClaim)) {
          return { kind: 'already_claimed' as const, runId: existing.id }
        }
        if (existing) {
          const isPendingResume = Boolean(existing.engineBackupId && existing.resumable)
          const isCurrentAttempt = !payload.resumeRequestedAt ||
            payload.resumeRequestedAt === existing.lastHeartbeatAt?.toISOString()
          if (Boolean(payload.resume) !== isPendingResume || !isCurrentAttempt) {
            return { kind: 'already_claimed' as const, runId: existing.id }
          }
          if (existing.enqueueSequence === null || existing.enqueueSequence === undefined) {
            existing.enqueueSequence = await allocateBackupEnqueueSequence(tx)
          }
          targetRow = existing
          if (!queueState.pendingQueue.some((row) => row.id === existing.id)) {
            queueState.pendingQueue.push(existing)
            queueState.pendingQueue.sort(comparePendingRunsFifo)
          }
        } else {
          // Non-scheduled call without runId (defensive fallback)
          const dest = findDestinationById(config, payload.destinationId ?? config.defaultDestinationId)
          if (!dest || !dest.configured || !dest.target || !config.configured) {
            return { kind: 'unconfigured' as const, destinationId: payload.destinationId ?? config.defaultDestinationId }
          }
          const enqueueSequence = await allocateBackupEnqueueSequence(tx)
          const admitted = tx.create(BackupRun, {
            status: 'pending',
            trigger: payload.trigger ?? 'manual',
            scheduleId: payload.scheduleId ?? null,
            executionContext: { tenantId: payload.tenantId ?? null, verifyAfter: payload.verifyAfter === true },
            triggeredByUserId: payload.userId ?? null,
            label: payload.label ?? null,
            storageDestinationId: dest.id,
            storageTargetFingerprint: dest.fingerprint,
            storageProviderId: dest.providerId,
            enqueueSequence,
            recipientSetFingerprint: config.recipientSetFingerprint,
            resumable: false,
            verifyStatus: 'none',
          })
          tx.persist(admitted)
          await tx.flush()
          targetRow = admitted
          queueState.pendingQueue.push(admitted)
          queueState.pendingQueue.sort(comparePendingRunsFifo)
        }
      }

      // FIFO single-flight enforcement:
      // 1. No run may be live running
      if (queueState.liveRunning) {
        return {
          kind: 'deferred' as const,
          reason: 'busy' as const,
          runId: targetRow.id,
          activeRunId: queueState.liveRunning.id,
        }
      }

      // 2. Only the oldest eligible pending row in persisted FIFO order may claim
      const oldestPending = queueState.pendingQueue[0]
      if (oldestPending && oldestPending.id !== targetRow.id) {
        return {
          kind: 'deferred' as const,
          reason: 'fifo' as const,
          runId: targetRow.id,
          activeRunId: oldestPending.id,
        }
      }

      const attemptId = randomUUID()
      targetRow.runAttemptId = attemptId
      targetRow.status = 'running'
      targetRow.startedAt ??= now
      targetRow.finishedAt = null
      targetRow.retentionExpiresAt = null
      targetRow.lastHeartbeatAt = now
      targetRow.engineVersion = BACKUP_ENGINE_VERSION
      targetRow.recipientSetFingerprint = config.recipientSetFingerprint
      targetRow.errorCode = null
      tx.persist(targetRow)
      await tx.flush()
      return { kind: 'claimed' as const, runId: targetRow.id, attemptId }
    })

    if (claimResult.kind === 'schedule_replay') {
      return { status: claimResult.status, runId: claimResult.runId }
    }

    if (claimResult.kind === 'already_claimed') {
      return { status: 'skipped', runId: claimResult.runId }
    }

    if (claimResult.kind === 'deferred') {
      logger.info('Deferring backup run under FIFO single-flight queue', {
        runId: claimResult.runId,
        reason: claimResult.reason,
        activeRunId: claimResult.activeRunId,
      })
      if (claimResult.reason === 'fifo') {
        // Out-of-order delivery while no run is active: ensure the earlier FIFO head is awake.
        await kickNextPendingFifoBackupRun(container, em, config, {
          enqueueRun: overrides.enqueueRun,
          now: overrides.now,
        })
      }
      if (overrides.throwOnDeferred) {
        throw new BackupQueueDeferredError(claimResult.reason, claimResult.runId, claimResult.activeRunId)
      }
      return {
        status: 'deferred',
        runId: claimResult.runId,
        reason: claimResult.reason,
        activeRunId: claimResult.activeRunId,
      }
    }

    if (claimResult.kind === 'skipped') {
      logger.info('Skipping backup run because the destination already has an active run', {
        activeRunId: claimResult.activeRunId,
        trigger: payload.trigger ?? 'schedule',
        scheduleId: payload.scheduleId ?? null,
      })
      return { status: 'skipped', runId: claimResult.activeRunId }
    }
    if (claimResult.kind === 'missing') {
      logger.warn('Backup run record not found for worker job', { runId: payload.runId })
      return { status: 'skipped', runId: null }
    }
    if (claimResult.kind === 'unconfigured') {
      logger.warn('Skipping scheduled backup because target destination is not configured', {
        errorCode: 'destination_not_configured',
        destinationId: claimResult.destinationId ?? null,
        missing: config.missing,
        scheduleId: payload.scheduleId ?? null,
      })
      return { status: 'skipped', runId: null }
    }

    shouldKickNextFifo = true
    const fork = em.fork()
    const run = await fork.findOne(BackupRun, { id: claimResult.runId })
    if (!run) {
      logger.warn('Backup run record not found after claim', { runId: claimResult.runId })
      return { status: 'skipped', runId: null }
    }
    const execution = run.executionContext
      ? { ...run.executionContext, userId: run.triggeredByUserId ?? null }
      : payload
    const eventAudience = buildEventAudience(execution)

    const runId = run.id
    const ownershipAbort = new AbortController()
    const signal = overrides.signal ? AbortSignal.any([overrides.signal, ownershipAbort.signal]) : ownershipAbort.signal
    const mutateOwnedRun = <T>(mutate: (owned: BackupRun) => T): Promise<T | null> =>
      withBackupRunUpdateLock(em, runId, async (tx, current) => {
        if (!current || current.status !== 'running' || current.runAttemptId !== claimResult.attemptId || current.deletionClaim) {
          ownershipAbort.abort(new Error('[internal] Backup execution lease lost'))
          return null
        }
        const result = mutate(current)
        await tx.flush()
        return result
      })
    if (run.runAttemptId !== claimResult.attemptId || run.status !== 'running') return { status: 'skipped', runId }

    const matchedDestination = resolveRunDestination(config, run)
    const destConfig = matchedDestination ? withDestinationConfig(config, matchedDestination) : null

    if (!destConfig || !destConfig.configured || !destConfig.target || !destConfig.workspaceDir) {
      const targetChanged = Boolean(
        payload.resume &&
          run.storageTargetFingerprint &&
          config.configured &&
          !matchedDestination,
      )
      const failureCode = targetChanged
        ? 'workspace_unavailable'
        : run.storageDestinationId && config.multiDestination && !matchedDestination
          ? 'destination_not_configured'
          : 'backup_not_configured'
      const failure = await mutateOwnedRun((owned) => {
        owned.status = payload.resume ? 'interrupted' : 'failed'
        owned.finishedAt = new Date()
        owned.retentionExpiresAt ??= resolveBackupRetentionExpiresAt(owned.finishedAt, config.retentionDays)
        owned.errorCode = failureCode
        owned.resumable = Boolean(payload.resume && owned.resumable)
        return { status: owned.status, resumable: owned.resumable }
      })
      if (!failure) return { status: 'skipped', runId }
      await emitBackupEvent(payload.resume ? 'backups.run.interrupted' : 'backups.run.failed', {
        ...eventAudience,
        runId,
        status: failure.status,
        resumable: failure.resumable,
        errorCode: failureCode,
      }).catch(reportBackupSideEffect('failed_event_failed', runId))
      return { status: failure.status, runId }
    }

    const fingerprint = backupTargetFingerprint(destConfig.target)
    const matchesTarget = payload.resume
      ? run.storageTargetFingerprint === fingerprint
      : !run.storageTargetFingerprint || run.storageTargetFingerprint === fingerprint
    let workspaceId: string | null = null
    try {
      workspaceId = await resolveBackupWorkspaceId(destConfig.workspaceDir, !payload.resume || !run.recoveryWorkspace)
    } catch (error) {
      reportBackupSideEffect('workspace_marker_failed', runId)(error)
    }
    const matchesWorkspace = Boolean(matchesTarget && workspaceId && (!run.recoveryWorkspace || workspaceId === run.recoveryWorkspace.id))
    const resumeWorkspace = payload.resume && matchesWorkspace
      ? await hasLocalWorkspaceForRun(destConfig, run)
      : null
    if (!matchesWorkspace || (payload.resume && !resumeWorkspace?.available)) {
      const failure = await mutateOwnedRun((owned) => {
        owned.status = payload.resume ? 'interrupted' : 'failed'
        owned.finishedAt = new Date()
        owned.lastHeartbeatAt = owned.finishedAt
        owned.retentionExpiresAt ??= resolveBackupRetentionExpiresAt(owned.finishedAt, destConfig.retentionDays)
        owned.errorCode = 'workspace_unavailable'
        if (matchesWorkspace) owned.resumable = false
        return { status: owned.status, resumable: owned.resumable, errorCode: owned.errorCode }
      })
      if (!failure) return { status: 'skipped', runId }
      await emitBackupEvent(payload.resume ? 'backups.run.interrupted' : 'backups.run.failed', {
        ...eventAudience,
        runId,
        status: failure.status,
        resumable: failure.resumable,
        errorCode: failure.errorCode,
      }).catch(reportBackupSideEffect('failed_event_failed', runId))
      return { status: failure.status, runId }
    }
    const providerId = getBackupTargetProviderId(destConfig.target)
    if (workspaceId) {
      const id = workspaceId
      const reserved = await mutateOwnedRun((owned) => {
        owned.storageTargetFingerprint = fingerprint
        owned.storageProviderId ??= providerId
        owned.storageDestinationId ??= matchedDestination?.id ?? null
        owned.recoveryWorkspace = { id, mode: resumeWorkspace?.mode === 'upload-only' ? 'upload-only' : 'partial' }
        return true
      })
      if (!reserved) return { status: 'skipped', runId }
    }

    const storage = overrides.storage ?? createBackupArtifactStorage(destConfig.target)
    const isRemote = isRemoteBackupStorage(storage)
    const engineOutputDir = resolveEngineOutputDir(destConfig)

    await emitBackupEvent('backups.run.started', {
      ...eventAudience,
      runId,
      trigger: run.trigger,
      destinationId: run.storageDestinationId ?? matchedDestination?.id ?? null,
      status: 'running',
    }).catch(reportBackupSideEffect('started_event_failed', runId))

    const tracker = new BackupProgressTracker(destConfig.progressThrottleMs)
    const checkpointedPaths = new Set<string>()
    const recordCheckpoint = (path: string) => {
      if (checkpointedPaths.has(path)) return
      checkpointedPaths.add(path)
      tracker.recordUploadedChunk(1)
    }
    let persistChain: Promise<void> = Promise.resolve()
    let engineBackupId: string | null = run.engineBackupId ?? null
    let storagePrefix: string | null = run.storagePrefix ?? (engineBackupId ? storage.storagePrefixForBackup(engineBackupId) : null)

    const persistProgressSnapshot = (snapshot: BackupRunProgress) => {
      persistChain = persistChain
        .then(async () => {
          await mutateOwnedRun((row) => {
            row.progress = snapshot
            row.lastHeartbeatAt = new Date()
            row.engineBackupId ??= engineBackupId
            row.storagePrefix ??= storagePrefix
          })
        })
        .catch(reportBackupSideEffect('progress_persist_failed', runId))
    }

    let heartbeatInFlight = false
    const heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight) return
      heartbeatInFlight = true
      void mutateOwnedRun((row) => { row.lastHeartbeatAt = new Date() })
        .catch(reportBackupSideEffect('heartbeat_failed', runId))
        .finally(() => { heartbeatInFlight = false })
    }, Math.min(destConfig.heartbeatIntervalMs, Math.floor(destConfig.heartbeatStaleMs / 2)))
    heartbeatTimer.unref()
    let releaseSealed: (() => Promise<void>) | undefined

    try {
      signal.throwIfAborted()
      await mkdir(engineOutputDir, { recursive: true, mode: 0o700 })
      await mkdir(destConfig.workspaceDir, { recursive: true, mode: 0o700 })
      const isResume = Boolean(payload.resume && run.engineBackupId)
      if (isRemote && isResume && run.engineBackupId) {
        releaseSealed = await acquireSealedBackupLock(destConfig.workspaceDir, run.engineBackupId)
        await mutateOwnedRun((owned) => { owned.lastHeartbeatAt = new Date() })
        signal.throwIfAborted()
      }
      let artifactPath: string | null = null
      let manifestSha256: string | null = run.manifestSha256 ?? null
      let consistency = run.consistency ?? null

      const publishedPath = isResume && run.engineBackupId ? join(engineOutputDir, run.engineBackupId) : null
      const hasSealedCheckpoint = publishedPath &&
        (await lstat(join(publishedPath, 'seal.age')).catch(ignoreMissingWorkspacePath))?.isFile()
      const uploadOnlyResume = isRemote && publishedPath && !hasSealedCheckpoint &&
        (await lstat(join(publishedPath, 'manifest.json')).catch(ignoreMissingWorkspacePath))?.isFile()

      if (uploadOnlyResume && run.engineBackupId) {
        artifactPath = join(engineOutputDir, run.engineBackupId)
        storagePrefix = run.storagePrefix ?? storage.storagePrefixForBackup(run.engineBackupId)
      } else {
        const identities = isResume ? (await loadBackupIdentities(destConfig)) ?? undefined : undefined
        const sourceFactory =
          overrides.sourceFactory ??
          tryResolve<BackupSourceFactory>(container, 'backupSourceFactory') ??
          createPostgresSource

        const nativeOptions: NativeOptions = {
          sourceService: destConfig.sourceService ?? undefined,
          binariesDir: destConfig.binariesDir,
          serviceFile: destConfig.serviceFile ?? '',
          passwordFile: destConfig.passwordFile ?? '',
          jobs: destConfig.jobs,
          signal,
          workspace: destConfig.workspaceDir,
        }

        const createOptions: CreateBackupOptions = {
          source: sourceFactory(nativeOptions),
          output: engineOutputDir,
          workspace: destConfig.workspaceDir,
          recipients: destConfig.recipients,
          labels: resolveSafeBackupEntityLabels(runId),
          jobs: destConfig.jobs,
          requireEncryption: true,
          noEncryption: false,
          reserveBytes: destConfig.reserveBytes,
          resume: isResume && run.engineBackupId ? run.engineBackupId : undefined,
          reserveBackupId: async (backupId) => {
            engineBackupId = backupId
            storagePrefix ??= storage.storagePrefixForBackup(backupId)
            await mutateOwnedRun((owned) => {
              owned.engineBackupId = backupId
              owned.storagePrefix = storagePrefix
            })
            signal.throwIfAborted()
          },
          identities,
          signal,
          chunkStorage: isRemote ? {
            upload: async (backupId, chunk, localPath) => {
              await storage.uploadFile(storagePrefix ?? storage.storagePrefixForBackup(backupId), chunk.path, localPath, signal)
              recordCheckpoint(chunk.path)
            },
            verify: async (backupId, chunk) => {
              if (!storage.verifyUploadedChunk) throw new BackupStorageError('download_failed', 'Remote checkpoint verification is unavailable')
              const verified = await storage.verifyUploadedChunk(storagePrefix ?? storage.storagePrefixForBackup(backupId), chunk.path, chunk, signal)
              if (verified) recordCheckpoint(chunk.path)
              return verified
            },
          } : undefined,
          progress: (event: ProgressEvent) => {
            if (event.runId && !engineBackupId) {
              engineBackupId = event.runId
              storagePrefix = storage.storagePrefixForBackup(event.runId)
            }
            const { snapshot, shouldFlush } = tracker.apply(event)
            if (shouldFlush) {
              persistProgressSnapshot(snapshot)
            }
          },
        }

        const result = await createBackup(createOptions)
        engineBackupId = result.backupId
        storagePrefix ??= storage.storagePrefixForBackup(result.backupId)
        artifactPath = result.artifactPath
        manifestSha256 = result.manifestSha256
        consistency = result.consistency

        // Persist sealed engine metadata before remote upload so upload-only resume can recover
        await mutateOwnedRun((sealedRow) => {
          sealedRow.engineBackupId = engineBackupId
          sealedRow.storagePrefix = storagePrefix
          sealedRow.manifestSha256 = manifestSha256
          sealedRow.consistency = consistency
          sealedRow.lastHeartbeatAt = new Date()
        })
        signal.throwIfAborted()
      }

      await persistChain

      // Read authoritative manifest metadata from sealed local artifact
      const manifestPath = join(artifactPath!, 'manifest.json')
      const manifestRaw = await readFile(manifestPath, 'utf8')
      const manifest: Manifest = manifestSchema.parse(JSON.parse(manifestRaw))
      const localManifestSha256 = createHash('sha256').update(manifestRaw).digest('hex')
      if (manifest.backupId !== engineBackupId || (manifestSha256 && manifestSha256 !== localManifestSha256)) {
        throw new BackupError('BACKUP_SEAL_INTEGRITY_FAILED', 4)
      }
      manifestSha256 = localManifestSha256

      // Stage B: Upload sealed artifact to remote target
      if (isRemote && storagePrefix && artifactPath) {
        releaseSealed ??= await acquireSealedBackupLock(destConfig.workspaceDir, manifest.backupId)
        await mutateOwnedRun((owned) => { owned.lastHeartbeatAt = new Date() })
        signal.throwIfAborted()
        await uploadRemainingFiles({
          storage,
          storagePrefix,
          localDir: artifactPath,
          legacyManifest: uploadOnlyResume ? manifest : undefined,
          tracker,
          signal,
        })
      }

      const finishedAt = new Date()
      const finalProgress = tracker.snapshot(true)
      const completion = await mutateOwnedRun((completedRow) => {
        completedRow.status = 'completed'
        completedRow.finishedAt = finishedAt
        completedRow.lastHeartbeatAt = finishedAt
        completedRow.engineBackupId = engineBackupId
        completedRow.storagePrefix = storagePrefix
        completedRow.manifestSha256 = manifestSha256
        completedRow.consistency = consistency ?? manifest.consistency.mode
        completedRow.sizeBytes = manifest.totalCipherBytes
        completedRow.chunkCount = manifest.chunkCount
        completedRow.recipientSetFingerprint =
          manifest.encryption.recipientSetFingerprint ?? destConfig.recipientSetFingerprint
        completedRow.retentionExpiresAt = resolveBackupRetentionExpiresAt(finishedAt, destConfig.retentionDays)
        completedRow.resumable = false
        completedRow.errorCode = null
        completedRow.progress = finalProgress
        const verificationAttempt = execution.verifyAfter ? reserveBackupVerification(completedRow, finishedAt) : null
        return { completedRow, verificationAttempt }
      })
      if (!completion) return { status: 'skipped', runId }
      const { completedRow, verificationAttempt } = completion

      if (isRemote && artifactPath) {
        await rm(artifactPath, { recursive: true, force: true })
          .catch(reportBackupSideEffect('workspace_cleanup_failed', runId))
        if (engineBackupId) {
          await rm(join(destConfig.workspaceDir, `${engineBackupId}.identity`), { force: true })
            .catch(reportBackupSideEffect('workspace_cleanup_failed', runId))
        }
      }

      await emitBackupEvent('backups.run.completed', {
        ...eventAudience,
        runId,
        engineBackupId,
        destinationId: completedRow.storageDestinationId ?? matchedDestination?.id ?? null,
        status: 'completed',
        sizeBytes: manifest.totalCipherBytes,
        chunkCount: manifest.chunkCount,
        consistency: completedRow.consistency,
      }).catch(reportBackupSideEffect('completed_event_failed', runId))

      if (completedRow.trigger === 'manual') {
        await notifyManualOutcome(container, {
          userId: completedRow.triggeredByUserId ?? execution.userId,
          tenantId: execution.tenantId,
          runId,
          succeeded: true,
        })
      }

      if (verificationAttempt) {
        const enqueueVerifyFn = overrides.enqueueVerify ?? enqueueBackupVerify
        try {
          await enqueueVerifyFn({
            runId,
            attemptId: verificationAttempt,
            tenantId: execution.tenantId ?? null,
            userId: execution.userId ?? null,
          })
        } catch (error) {
          reportBackupSideEffect('verify_enqueue_failed', runId)(error)
          try {
            await em.fork().nativeUpdate(
              BackupRun,
              {
                id: runId,
                status: 'completed',
                deletionClaim: null,
                verifyStatus: 'running',
                verifyAttemptId: verificationAttempt,
                verifyStartedAt: null,
              },
              { verifyStatus: 'failed', verifyHeartbeatAt: null, updatedAt: new Date() },
            )
          } catch (stateError) {
            reportBackupSideEffect('verify_enqueue_state_failed', runId)(stateError)
          }
        }
      }

      return { status: 'completed', runId }
    } catch (error) {
      await persistChain.catch(reportBackupSideEffect('progress_chain_failed', runId))
      if (ownershipAbort.signal.aborted) return { status: 'skipped', runId }
      const aborted = Boolean(overrides.signal?.aborted)
      const mapped = mapBackupErrorCode(error, aborted)
      const errorBackupId =
        error instanceof BackupError && error.context.backupId ? error.context.backupId : engineBackupId
      const finishedAt = new Date()

      const workspaceCheck = errorBackupId
        ? await hasLocalWorkspaceForRun(destConfig, { engineBackupId: errorBackupId, resumable: true })
        : { available: false, mode: 'none' as const }

      const isResumable = workspaceCheck.available && (mapped.resumable || workspaceCheck.mode !== 'none')
      const finalStatus: BackupRunStatus =
        aborted || mapped.code === 'interrupted' ? 'interrupted' : 'failed'

      const failedRow = await mutateOwnedRun((failedRow) => {
        failedRow.status = finalStatus
        failedRow.finishedAt = finishedAt
        failedRow.retentionExpiresAt = resolveBackupRetentionExpiresAt(finishedAt, destConfig.retentionDays)
        failedRow.lastHeartbeatAt = finishedAt
        if (errorBackupId) {
          failedRow.engineBackupId = errorBackupId
          failedRow.storagePrefix = failedRow.storagePrefix ?? storage.storagePrefixForBackup(errorBackupId)
        }
        failedRow.resumable = isResumable
        if (workspaceId && workspaceCheck.mode !== 'none') {
          failedRow.recoveryWorkspace = { id: workspaceId, mode: workspaceCheck.mode }
        }
        failedRow.errorCode = mapped.code
        failedRow.progress = tracker.snapshot(false)
        return failedRow
      })
      if (!failedRow) return { status: 'skipped', runId }

      const eventId = finalStatus === 'interrupted' ? 'backups.run.interrupted' : 'backups.run.failed'
      await emitBackupEvent(eventId, {
        ...eventAudience,
        runId,
        destinationId: failedRow.storageDestinationId ?? matchedDestination?.id ?? null,
        status: finalStatus,
        resumable: isResumable,
        errorCode: mapped.code,
      }).catch(reportBackupSideEffect('failure_event_failed', runId))

      if (failedRow?.trigger === 'manual') {
        await notifyManualOutcome(container, {
          userId: failedRow.triggeredByUserId ?? execution.userId,
          tenantId: execution.tenantId,
          runId,
          succeeded: false,
          errorCode: mapped.code,
        })
      }

      if (!aborted) {
        logger.error('Backup run failed', { runId, code: mapped.code, resumable: isResumable })
        reportTelemetryError(error, {
          module: 'backups',
          code: 'backups.run_failed',
          attributes: { errorCode: mapped.code, runId },
        })
      }

      return { status: finalStatus, runId }
    } finally {
      clearInterval(heartbeatTimer)
      if (!overrides.storage) {
        await storage.close?.().catch(reportBackupSideEffect('storage_close_failed', runId))
      }
      await releaseSealed?.().catch(reportBackupSideEffect('workspace_lock_release_failed', runId))
    }
  } finally {
    if (shouldKickNextFifo) {
      await kickNextPendingFifoBackupRun(container, em, config, {
        enqueueRun: overrides.enqueueRun,
        now: overrides.now,
      })
    }
    await closeBackupConfigDrivers(config)
  }
}

export interface SerializedBackupRun {
  id: string
  status: BackupRunStatus
  trigger: string
  scheduleId: string | null
  triggeredByUserId: string | null
  label: string | null
  progressJobId: string | null
  engineBackupId: string | null
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  sizeBytes: string | null
  chunkCount: number | null
  manifestSha256: string | null
  recipientSetFingerprint: string | null
  consistency: string | null
  engineVersion: string | null
  progress: BackupRunProgress | null
  lastHeartbeatAt: string | null
  resumable: boolean
  canResume: boolean
  deletionPending: boolean
  resumeUnavailableReason: string | null
  verifyStatus: string
  verificationStale?: boolean
  verifiedAt: string | null
  retentionExpiresAt: string | null
  errorCode: string | null
  storageProviderId: string | null
  storageDestinationId?: string | null
  destinationLabel?: string | null
  matchedDestinationId?: string | null
  matchesActiveTarget?: boolean
  isNewestCompleted: boolean
  createdAt: string
  updatedAt: string
}

export function serializeBackupRun(
  run: BackupRun,
  options: {
    canResume?: boolean
    isNewestCompleted?: boolean
    config?: ResolvedBackupConfig
    activeTargetFingerprint?: string | null
    activeProviderId?: string | null
  } = {},
): SerializedBackupRun {
  const canResume = Boolean(options.canResume && run.resumable && !run.deletionClaim)
  const durationMs =
    run.startedAt && run.finishedAt ? Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()) : null

  let matchesActiveTarget: boolean | undefined
  let matchedDestinationId: string | null | undefined
  let destinationLabel: string | null | undefined
  let storageDestinationId: string | null | undefined = run.storageDestinationId ?? null
  let storageProviderId: string | null = run.storageProviderId ?? null

  if (options.config) {
    const matchedByFp = run.storageTargetFingerprint
      ? findDestinationByFingerprint(options.config, run.storageTargetFingerprint)
      : null
    const matchedById = !run.storageTargetFingerprint && run.storageDestinationId
      ? findDestinationById(options.config, run.storageDestinationId)
      : null
    const matched = matchedByFp ?? (matchedById && matchedById.configured ? matchedById : null)

    if (run.storageTargetFingerprint) {
      matchesActiveTarget = matched !== null
    } else if (run.status === 'pending' && matchedById) {
      matchesActiveTarget = matchedById.configured
    } else {
      matchesActiveTarget = matched !== null
    }

    matchedDestinationId = matched?.id ?? null
    storageDestinationId = run.storageDestinationId ?? matched?.id ?? null
    destinationLabel =
      matched?.label ??
      (run.storageDestinationId
        ? (findDestinationById(options.config, run.storageDestinationId)?.label ?? run.storageDestinationId)
        : null)

    if (
      !storageProviderId &&
      matched &&
      (matched.providerId === BUILTIN_S3_PROVIDER_ID || matched.providerId === BUILTIN_DIRECTORY_PROVIDER_ID)
    ) {
      storageProviderId = matched.providerId
    }
  } else {
    matchesActiveTarget =
      options.activeTargetFingerprint !== undefined
        ? Boolean(
            options.activeTargetFingerprint &&
              run.storageTargetFingerprint &&
              run.storageTargetFingerprint === options.activeTargetFingerprint,
          )
        : undefined
    if (
      !storageProviderId &&
      matchesActiveTarget === true &&
      (options.activeProviderId === BUILTIN_S3_PROVIDER_ID ||
        options.activeProviderId === BUILTIN_DIRECTORY_PROVIDER_ID)
    ) {
      storageProviderId = options.activeProviderId
    }
  }

  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    scheduleId: run.scheduleId ?? null,
    triggeredByUserId: run.triggeredByUserId ?? null,
    label: run.label ?? null,
    progressJobId: run.progressJobId ?? null,
    engineBackupId: run.engineBackupId ?? null,
    startedAt: run.startedAt ? run.startedAt.toISOString() : null,
    finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
    durationMs,
    sizeBytes: run.sizeBytes !== null && run.sizeBytes !== undefined ? String(run.sizeBytes) : null,
    chunkCount: run.chunkCount ?? null,
    manifestSha256: run.manifestSha256 ?? null,
    recipientSetFingerprint: run.recipientSetFingerprint ?? null,
    consistency: run.consistency ?? null,
    engineVersion: run.engineVersion ?? null,
    progress: run.progress ?? null,
    lastHeartbeatAt: run.lastHeartbeatAt ? run.lastHeartbeatAt.toISOString() : null,
    resumable: run.resumable,
    canResume,
    deletionPending: Boolean(run.deletionClaim),
    resumeUnavailableReason: run.resumable && !canResume && !run.deletionClaim ? 'workspace_unavailable' : null,
    verifyStatus: run.verifyStatus,
    verificationStale: run.verifyStatus === 'running' && options.config
      ? !hasLiveBackupVerification(run, options.config.heartbeatStaleMs, new Date())
      : undefined,
    verifiedAt: run.verifiedAt ? run.verifiedAt.toISOString() : null,
    retentionExpiresAt: run.retentionExpiresAt ? run.retentionExpiresAt.toISOString() : null,
    errorCode: run.errorCode ?? null,
    storageProviderId,
    ...(storageDestinationId !== undefined ? { storageDestinationId } : {}),
    ...(destinationLabel !== undefined ? { destinationLabel } : {}),
    ...(matchedDestinationId !== undefined ? { matchedDestinationId } : {}),
    ...(matchesActiveTarget !== undefined ? { matchesActiveTarget } : {}),
    isNewestCompleted: Boolean(options.isNewestCompleted),
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  }
}
