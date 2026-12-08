import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { beginBoundedArchiveDeletion, withBackupRunUpdateLock } from './archiveLock'
import { hasLiveBackupVerification } from './verifyAttempt'
import { resolveBackupConfig } from './config'
import { backupTargetFingerprint } from './storageTarget'
import { BackupStorageError, createBackupArtifactStorage, type BackupArtifactStorage } from './storage'

const logger = createLogger('backups').child({ component: 'retentionService' })
const RETENTION_BATCH_SIZE = 100

export interface ExecuteBackupRetentionOverrides {
  env?: NodeJS.ProcessEnv
  storage?: BackupArtifactStorage
  now?: Date
}

export interface BackupRetentionResult {
  inspected: number
  expired: number
  protectedRunId: string | null
  skippedUnconfigured: boolean
}

export async function executeBackupRetention(
  container: AppContainer,
  overrides: ExecuteBackupRetentionOverrides = {},
): Promise<BackupRetentionResult> {
  const config = await resolveBackupConfig(overrides.env ?? process.env)
  if (!config.target) {
    logger.info('Skipping backup retention sweep because no backup target is configured')
    return { inspected: 0, expired: 0, protectedRunId: null, skippedUnconfigured: true }
  }

  const storage = overrides.storage ?? createBackupArtifactStorage(config.target)
  const fingerprint = backupTargetFingerprint(config.target)
  const now = overrides.now ?? new Date()
  const em = container.resolve<EntityManager>('em')
  const newestCompleted = await em.fork().findOne(
    BackupRun,
    { status: 'completed' },
    { fields: ['id'], orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  )

  if (!newestCompleted) {
    return { inspected: 0, expired: 0, protectedRunId: null, skippedUnconfigured: false }
  }

  let afterId: string | undefined
  let inspected = 0
  let expiredCount = 0
  for (;;) {
    const fork = em.fork()
    const candidates: BackupRun[] = await fork.find(
      BackupRun,
      {
        status: 'completed',
        deletionClaim: null,
        retentionExpiresAt: { $lt: now },
        id: { $ne: newestCompleted.id, ...(afterId ? { $gt: afterId } : {}) },
      },
      { orderBy: { id: 'asc' }, limit: RETENTION_BATCH_SIZE },
    )
    for (const candidate of candidates) {
      inspected += 1
      try {
        expiredCount += await withBackupRunUpdateLock(em, candidate.id, async (tx, run) => {
          if (!run || run.status !== 'completed' || run.deletionClaim ||
            !run.retentionExpiresAt || run.retentionExpiresAt >= now ||
            hasLiveBackupVerification(run, config.heartbeatStaleMs, overrides.now ?? new Date())) return 0

          if (!run.storagePrefix || run.storageTargetFingerprint !== fingerprint) {
            throw new BackupStorageError('delete_failed', 'Backup archive target could not be confirmed')
          }
          const signal = await beginBoundedArchiveDeletion(tx, config)
          await storage.deleteArtifact(run.storagePrefix, signal)
          signal.throwIfAborted()
          run.status = 'expired'
          run.resumable = false
          if (run.verifyStatus === 'running') run.verifyStatus = 'failed'
          await tx.flush()
          return 1
        })
      } catch (error) {
        logger.error('Failed to expire backup archive during retention sweep', {
          runId: candidate.id,
          err: error,
        })
        getTelemetryRuntime()?.reportError(error, { module: 'backups', code: 'backups.retention_delete_failed' })
      }
    }
    if (candidates.length < RETENTION_BATCH_SIZE) break
    afterId = candidates[candidates.length - 1].id
  }

  return {
    inspected,
    expired: expiredCount,
    protectedRunId: newestCompleted.id,
    skippedUnconfigured: false,
  }
}
