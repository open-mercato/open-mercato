import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { withBackupRunUpdateLock } from './archiveLock'
import { hasLiveBackupVerification } from './verifyAttempt'
import { resolveBackupConfig, resolveBackupRetentionExpiresAt } from './config'
import { removeBackupArtifacts } from './deletionService'
import { reconcileStaleAndFindActiveRun } from './runService'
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
  const legacyCutoff = resolveBackupRetentionExpiresAt(now, -config.retentionDays)
  const em = container.resolve<EntityManager>('em')
  await reconcileStaleAndFindActiveRun(em, config.heartbeatStaleMs, now)

  const newestCompleted = await em.fork().findOne(
    BackupRun,
    { status: 'completed' },
    { fields: ['id'], orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  )

  let afterId: string | undefined
  let inspected = 0
  let expiredCount = 0
  for (;;) {
    const candidates: BackupRun[] = await em.fork().find(
      BackupRun,
      {
        deletionClaim: null,
        storageTargetFingerprint: fingerprint,
        $or: [
          { status: 'completed', retentionExpiresAt: { $lt: now } },
          {
            status: { $in: ['failed', 'interrupted'] },
            $or: [
              { retentionExpiresAt: { $lt: now } },
              { retentionExpiresAt: null, finishedAt: { $lt: legacyCutoff } },
            ],
          },
        ],
        ...(newestCompleted || afterId ? {
          id: { ...(newestCompleted ? { $ne: newestCompleted.id } : {}), ...(afterId ? { $gt: afterId } : {}) },
        } : {}),
      },
      { orderBy: { id: 'asc' }, limit: RETENTION_BATCH_SIZE },
    )
    for (const candidate of candidates) {
      inspected += 1
      try {
        expiredCount += await withBackupRunUpdateLock(em, candidate.id, async (tx, run) => {
          if (!run || run.deletionClaim || run.storageTargetFingerprint !== fingerprint ||
            hasLiveBackupVerification(run, config.heartbeatStaleMs, overrides.now ?? new Date())) return 0
          const partial = run.status === 'failed' || run.status === 'interrupted'
          if (!partial && run.status !== 'completed') return 0

          const expiresAt = run.retentionExpiresAt ?? (partial && run.finishedAt
            ? resolveBackupRetentionExpiresAt(run.finishedAt, config.retentionDays)
            : null)
          if (!expiresAt || expiresAt >= now) return 0

          if (run.storagePrefix || run.engineBackupId) {
            if (partial && (!run.recoveryWorkspace || !run.engineBackupId)) {
              throw new BackupStorageError('delete_failed', 'Backup recovery volume could not be confirmed')
            }
            if (partial && run.engineBackupId) {
              run.storagePrefix ??= storage.storagePrefixForBackup(run.engineBackupId)
            }
            await removeBackupArtifacts(tx, run, config, partial, storage)
          }
          run.status = 'expired'
          run.retentionExpiresAt = expiresAt
          run.resumable = false
          run.recoveryWorkspace = null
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
    protectedRunId: newestCompleted?.id ?? null,
    skippedUnconfigured: false,
  }
}
