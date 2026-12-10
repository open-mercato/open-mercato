import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun, type BackupDeletionClaim } from '../data/entities'
import { emitBackupEvent } from '../events'
import { beginBoundedArchiveDeletion, findBackupRunForUpdate, withBackupRunUpdateLock } from './archiveLock'
import type { ResolvedBackupConfig } from './config'
import { contained, privateDirectory, privateFile } from './engine/artifacts'
import { acquireBackupLock } from './engine/lock'
import { reconcileStaleAndFindActiveRun, withBackupSingleFlightLock } from './runService'
import { BackupStorageError, createBackupArtifactStorage, type BackupArtifactStorage } from './storage'
import { backupTargetFingerprint, isRemoteBackupTarget } from './storageTarget'
import { hasLiveBackupVerification } from './verifyAttempt'
import { acquireSealedBackupLock, resolveBackupWorkspaceId } from './workspace'

const logger = createLogger('backups').child({ component: 'deletionService' })
const ENGINE_BACKUP_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

type DeletionAdmission =
  | { kind: 'claimed'; claim: BackupDeletionClaim }
  | { kind: 'not_found' | 'deleted' | 'running' | 'newest' | 'verifying' | 'target_unavailable' }

export type BackupDeletionJob = {
  runId: string
  deletionId: string
  tenantId?: string | null
  userId?: string | null
}

function hasArchiveResources(run: BackupRun): boolean {
  return Boolean(run.storagePrefix || run.engineBackupId)
}

function matchesDeletionTarget(run: BackupRun, claim: BackupDeletionClaim, config: ResolvedBackupConfig): boolean {
  if (!hasArchiveResources(run)) return claim.targetFingerprint === null
  return Boolean(config.target && run.storageTargetFingerprint &&
    run.storageTargetFingerprint === claim.targetFingerprint &&
    backupTargetFingerprint(config.target) === claim.targetFingerprint)
}

export async function claimBackupDeletion(
  em: EntityManager,
  runId: string,
  config: ResolvedBackupConfig,
): Promise<DeletionAdmission> {
  return withBackupSingleFlightLock(em, async (tx) => {
    const now = new Date()
    await reconcileStaleAndFindActiveRun(tx, config.heartbeatStaleMs, now, undefined, { useExistingManager: true })
    const run = await findBackupRunForUpdate(tx, runId)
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
    const fingerprint = target ? backupTargetFingerprint(target) : null
    if (hasArchiveResources(run) && (!fingerprint || fingerprint !== run.storageTargetFingerprint)) {
      return { kind: 'target_unavailable' }
    }
    const claim: BackupDeletionClaim = {
      id: randomUUID(),
      targetFingerprint: fingerprint,
      workerOwned: Boolean(isRemoteBackupTarget(target) && run.engineBackupId),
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

async function lockBackupEngineDirectories(...paths: Array<string | null>): Promise<() => Promise<void>> {
  const releases: Array<() => Promise<void>> = []
  const release = async () => { await Promise.all(releases.map((unlock) => unlock())) }
  try {
    for (const path of paths) {
      if (path) releases.push(await acquireBackupLock(join(path, 'lock'), randomUUID()))
    }
  } catch (error) {
    await release()
    throw error
  }
  return release
}

async function lockDirectoryBackupForDeletion(config: ResolvedBackupConfig, run: BackupRun): Promise<(() => Promise<void>) | undefined> {
  const backupId = run.engineBackupId ?? run.storagePrefix
  if (config.target?.kind !== 'directory' || !('outputDir' in config.target) || !backupId || !ENGINE_BACKUP_ID.test(backupId)) return
  const root = await existingPrivatePath(config.target.outputDir, privateDirectory)
  if (!root) return
  const partial = await existingPrivatePath(await contained(root, `.${backupId}.partial`), privateDirectory)
  const sealed = await existingPrivatePath(await contained(root, backupId), privateDirectory)
  return lockBackupEngineDirectories(partial, sealed)
}

async function prepareWorkerCleanup(config: ResolvedBackupConfig, run: BackupRun) {
  const workspace = config.workspaceDir
  const backupId = run.engineBackupId
  if (!config.target || !workspace || !backupId || !ENGINE_BACKUP_ID.test(backupId)) {
    throw new BackupStorageError('delete_failed', 'Backup recovery workspace is unavailable')
  }
  await privateDirectory(workspace)
  const workspaceId = await resolveBackupWorkspaceId(workspace, false)
  if (run.recoveryWorkspace && workspaceId !== run.recoveryWorkspace.id) {
    throw new BackupStorageError('delete_failed', 'Backup deletion job was delivered to a different recovery volume')
  }

  const isRemote = isRemoteBackupTarget(config.target)
  const output = isRemote || !('outputDir' in config.target)
    ? await contained(workspace, 'staging')
    : config.target.outputDir
  const staging = await existingPrivatePath(output, privateDirectory)
  const identity = await existingPrivatePath(await contained(workspace, `${backupId}.identity`), privateFile)
  const partial = staging
    ? await existingPrivatePath(await contained(staging, `.${backupId}.partial`), privateDirectory)
    : null
  const sealed = staging
    ? await existingPrivatePath(await contained(staging, backupId), privateDirectory)
    : null
  const releaseSealed = isRemote ? await acquireSealedBackupLock(workspace, backupId) : undefined
  let releaseEngine: () => Promise<void>
  try {
    releaseEngine = await lockBackupEngineDirectories(partial, sealed)
  } catch (error) {
    await releaseSealed?.()
    throw error
  }
  return {
    release: async () => {
      try {
        await releaseEngine()
      } finally {
        await releaseSealed?.()
      }
    },
    remove: async () => {
      if (partial) await rm(partial, { recursive: true, force: true })
      if (sealed) await rm(sealed, { recursive: true, force: true })
      if (identity) await rm(identity, { force: true })
    },
  }
}

export async function removeBackupArtifacts(
  tx: EntityManager,
  run: BackupRun,
  config: ResolvedBackupConfig,
  workerOwned: boolean,
  storageOverride?: Pick<BackupArtifactStorage, 'deleteArtifact'>,
): Promise<void> {
  const signal = await beginBoundedArchiveDeletion(tx, config)
  const cleanup = workerOwned ? await prepareWorkerCleanup(config, run) : null
  const releaseDirectory = workerOwned ? undefined : await lockDirectoryBackupForDeletion(config, run)
  try {
    signal.throwIfAborted()
    if (run.storagePrefix && config.target) {
      const storage = storageOverride ?? createBackupArtifactStorage(config.target)
      await storage.deleteArtifact(run.storagePrefix, signal)
    }
    signal.throwIfAborted()
    await cleanup?.remove()
  } finally {
    await cleanup?.release()
    await releaseDirectory?.()
  }
  signal.throwIfAborted()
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
  const remove = async (tx: EntityManager, run: BackupRun | null) => {
    const claim = run?.deletionClaim
    if (!run || !claim || claim.id !== job.deletionId) return false
    if (claim.workerOwned !== options.workerOwned || !matchesDeletionTarget(run, claim, config)) {
      throw new BackupStorageError('delete_failed', 'Backup deletion target or recovery worker changed')
    }
    await removeBackupArtifacts(tx, run, config, claim.workerOwned, options.storage)
    run.status = 'deleted'
    run.resumable = false
    run.recoveryWorkspace = null
    run.deletionClaim = null
    await tx.flush()
    return true
  }

  let deleted: boolean
  try {
    deleted = await withBackupRunUpdateLock(em, job.runId, remove)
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
