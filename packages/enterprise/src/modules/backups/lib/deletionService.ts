import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun, type BackupDeletionClaim } from '../data/entities'
import { emitBackupEvent } from '../events'
import type { BackupTargetConfig, ResolvedBackupConfig } from './config'
import { contained, privateDirectory, privateFile } from './engine/artifacts'
import { acquireBackupLock } from './engine/lock'
import { reconcileStaleAndFindActiveRun, withBackupSingleFlightLock } from './runService'
import { BackupStorageError, createBackupArtifactStorage, type BackupArtifactStorage } from './storage'
import { hasLiveBackupVerification } from './verifyAttempt'
import { resolveBackupWorkspaceId } from './workspace'

const logger = createLogger('backups').child({ component: 'deletionService' })
const ENGINE_BACKUP_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const MINIMUM_DELETION_TIMEOUT_MS = 10 * 60 * 1000
const DELETION_TRANSACTION_GRACE_MS = 5000

type DeletionAdmission =
  | { kind: 'claimed'; claim: BackupDeletionClaim }
  | { kind: 'not_found' | 'deleted' | 'running' | 'newest' | 'verifying' | 'target_unavailable' }

export type BackupDeletionJob = {
  runId: string
  deletionId: string
  tenantId?: string | null
  userId?: string | null
}

function targetFingerprint(target: BackupTargetConfig): string {
  const identity = target.kind === 'directory'
    ? [target.kind, target.outputDir]
    : [target.kind, target.bucket, target.region, target.endpoint, target.prefix, target.forcePathStyle]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function hasArchiveResources(run: BackupRun): boolean {
  return Boolean(run.storagePrefix || run.engineBackupId)
}

function matchesDeletionTarget(run: BackupRun, claim: BackupDeletionClaim, config: ResolvedBackupConfig): boolean {
  if (!hasArchiveResources(run)) return claim.targetFingerprint === null
  return Boolean(config.target && targetFingerprint(config.target) === claim.targetFingerprint)
}

export async function claimBackupDeletion(
  em: EntityManager,
  runId: string,
  config: ResolvedBackupConfig,
): Promise<DeletionAdmission> {
  return withBackupSingleFlightLock(em, async (tx) => {
    const now = new Date()
    await reconcileStaleAndFindActiveRun(tx, config.heartbeatStaleMs, now, undefined, { useExistingManager: true })
    const run = await tx.findOne(BackupRun, { id: runId })
    if (!run) return { kind: 'not_found' }
    if (run.status === 'deleted') return { kind: 'deleted' }
    if (run.status === 'pending' || run.status === 'running') return { kind: 'running' }
    if (hasLiveBackupVerification(run, config.heartbeatStaleMs, now)) {
      return { kind: 'verifying' }
    }
    if (run.deletionClaim) {
      return matchesDeletionTarget(run, run.deletionClaim, config)
        ? { kind: 'claimed', claim: run.deletionClaim }
        : { kind: 'target_unavailable' }
    }
    if (run.status === 'completed') {
      const newest = await tx.findOne(
        BackupRun,
        { status: 'completed' },
        { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }] },
      )
      if (newest?.id === run.id) return { kind: 'newest' }
    }
    const target = hasArchiveResources(run) ? config.target : null
    if (hasArchiveResources(run) && !target) return { kind: 'target_unavailable' }
    const claim: BackupDeletionClaim = {
      id: randomUUID(),
      targetFingerprint: target ? targetFingerprint(target) : null,
      workerOwned: Boolean(target?.kind === 's3' && run.engineBackupId),
    }
    run.deletionClaim = claim
    await tx.flush()
    return { kind: 'claimed', claim }
  })
}

async function existingPrivatePath(path: string, validate: (path: string) => Promise<void>): Promise<string | null> {
  try {
    await validate(path)
    return path
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function prepareWorkerCleanup(config: ResolvedBackupConfig, run: BackupRun) {
  const workspace = config.workspaceDir
  const backupId = run.engineBackupId
  if (config.target?.kind !== 's3' || !workspace || !backupId || !ENGINE_BACKUP_ID.test(backupId)) {
    throw new BackupStorageError('delete_failed', 'Backup recovery workspace is unavailable')
  }
  await privateDirectory(workspace)
  const workspaceId = await resolveBackupWorkspaceId(workspace, false)
  if (run.recoveryWorkspace && workspaceId !== run.recoveryWorkspace.id) {
    throw new BackupStorageError('delete_failed', 'Backup deletion job was delivered to a different recovery volume')
  }

  const staging = await existingPrivatePath(await contained(workspace, 'staging'), privateDirectory)
  const identity = await existingPrivatePath(await contained(workspace, `${backupId}.identity`), privateFile)
  const partial = staging
    ? await existingPrivatePath(await contained(staging, `.${backupId}.partial`), privateDirectory)
    : null
  const sealed = staging
    ? await existingPrivatePath(await contained(staging, backupId), privateDirectory)
    : null
  const release = partial ? await acquireBackupLock(join(partial, 'lock'), randomUUID()) : undefined
  return {
    release,
    remove: async () => {
      if (partial) await rm(partial, { recursive: true, force: true })
      if (sealed) await rm(sealed, { recursive: true, force: true })
      if (identity) await rm(identity, { force: true })
    },
  }
}

export function reportBackupDeletionError(error: unknown, runId: string, code = 'backups.delete_artifact_failed') {
  logger.error('Failed to delete backup', { runId, code, err: error })
  reportTelemetryError(error, { module: 'backups', code, attributes: { runId } })
}

export async function executeBackupDeletion(
  em: EntityManager,
  job: BackupDeletionJob,
  config: ResolvedBackupConfig,
  options: { workerOwned: boolean; storage?: Pick<BackupArtifactStorage, 'deleteArtifact'> },
): Promise<void> {
  const remove = async (tx: EntityManager) => {
    const run = await tx.findOne(BackupRun, { id: job.runId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    const claim = run?.deletionClaim
    if (!run || !claim || claim.id !== job.deletionId) return false
    if (claim.workerOwned !== options.workerOwned || !matchesDeletionTarget(run, claim, config)) {
      throw new BackupStorageError('delete_failed', 'Backup deletion target or recovery worker changed')
    }
    const timeoutMs = Math.max(
      MINIMUM_DELETION_TIMEOUT_MS,
      config.target?.kind === 's3' ? config.target.timeoutMs ?? 0 : 0,
    )
    if (typeof tx.execute === 'function') {
      await tx.execute("select set_config('idle_in_transaction_session_timeout', ?, true)", [
        `${timeoutMs + DELETION_TRANSACTION_GRACE_MS}ms`,
      ])
    }
    const signal = AbortSignal.timeout(timeoutMs)
    const cleanup = claim.workerOwned ? await prepareWorkerCleanup(config, run) : null
    try {
      signal.throwIfAborted()
      if (run.storagePrefix && config.target) {
        const storage = options.storage ?? createBackupArtifactStorage(config.target)
        await storage.deleteArtifact(run.storagePrefix, signal)
      }
      signal.throwIfAborted()
      await cleanup?.remove()
    } finally {
      await cleanup?.release?.()
    }
    signal.throwIfAborted()
    run.status = 'deleted'
    run.resumable = false
    run.recoveryWorkspace = null
    run.deletionClaim = null
    await tx.flush()
    return true
  }

  let deleted: boolean
  try {
    const fork = em.fork()
    deleted = typeof fork.transactional === 'function' ? await fork.transactional(remove) : await remove(fork)
  } catch (error) {
    reportBackupDeletionError(error, job.runId)
    throw error
  }

  if (deleted && job.tenantId && job.userId) {
    await emitBackupEvent('backups.run.deleted', {
      runId: job.runId,
      tenantId: job.tenantId,
      recipientUserId: job.userId,
      status: 'deleted',
    }).catch((error: unknown) => reportBackupDeletionError(error, job.runId, 'backups.deleted_event_failed'))
  }
}
