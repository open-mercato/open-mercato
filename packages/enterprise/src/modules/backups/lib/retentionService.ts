import { QueryOrder, type EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { withBackupRunUpdateLock } from './archiveLock'
import { hasLiveBackupVerification } from './verifyAttempt'
import {
  closeBackupConfigDrivers,
  resolveBackupConfig,
  resolveBackupRetentionExpiresAt,
  type ResolvedBackupDestination,
} from './config'
import { removeBackupArtifacts } from './deletionService'
import { kickNextPendingFifoBackupRun } from './runService'
import { getEffectiveDestinations, withDestinationConfig } from './storageTarget'
import { BackupStorageError, createBackupArtifactStorage, type BackupArtifactStorage } from './storage'

const logger = createLogger('backups').child({ component: 'retentionService' })
const RETENTION_BATCH_SIZE = 100

export interface ExecuteBackupRetentionOverrides {
  env?: NodeJS.ProcessEnv
  storage?: BackupArtifactStorage
  storageByDestinationId?: Record<string, BackupArtifactStorage>
  now?: Date
}

export interface BackupRetentionResult {
  inspected: number
  expired: number
  protectedRunId: string | null
  protectedRunIds?: Record<string, string | null>
  skippedUnconfigured: boolean
}

export async function executeBackupRetention(
  container: AppContainer,
  overrides: ExecuteBackupRetentionOverrides = {},
): Promise<BackupRetentionResult> {
  const config = await resolveBackupConfig(overrides.env ?? process.env)
  try {
    const now = overrides.now ?? new Date()
    const em = container.resolve<EntityManager>('em')
    await kickNextPendingFifoBackupRun(container, em, config, { now })

    const activeDestinations: ResolvedBackupDestination[] = getEffectiveDestinations(config).filter(
      (dest) => dest.target !== null && dest.fingerprint !== null,
    )
    if (activeDestinations.length === 0) {
      logger.info('Skipping backup retention sweep because no backup target is configured')
      return { inspected: 0, expired: 0, protectedRunId: null, protectedRunIds: {}, skippedUnconfigured: true }
    }

    let inspected = 0
    let expiredCount = 0
    const protectedRunIds: Record<string, string | null> = {}

    for (const dest of activeDestinations) {
      const fingerprint = dest.fingerprint!
      const destConfig = withDestinationConfig(config, dest)
      const legacyCutoff = resolveBackupRetentionExpiresAt(now, -dest.retentionDays)
      const overrideStorage =
        overrides.storageByDestinationId?.[dest.id] ??
        (activeDestinations.length === 1 ? overrides.storage : undefined)
      const storage = overrideStorage ?? createBackupArtifactStorage(dest.target!)

      try {
        // Protect the newest completed backup independently per destination (by storageTargetFingerprint).
        // In legacy single-destination mode, include pre-fingerprint rows (storageTargetFingerprint: null)
        // alongside the active fingerprint (preserving legacy TC-BACKUPS-DELETE-001 contract) while
        // excluding completed rows belonging to a different target fingerprint.
        const newestOrderBy = [
          { finishedAt: QueryOrder.DESC_NULLS_LAST },
          { createdAt: 'desc' as const },
          { id: 'desc' as const },
        ]
        const newestWhere: Record<string, unknown> = config.multiDestination
          ? { status: 'completed', storageTargetFingerprint: fingerprint }
          : {
              status: 'completed',
              $or: [
                { storageTargetFingerprint: fingerprint },
                { storageTargetFingerprint: null },
              ],
            }
        // Fork to read fresh completed rows outside any stale identity map.
        const newestCompleted = await em.fork().findOne(
          BackupRun,
          newestWhere,
          { fields: ['id'], orderBy: newestOrderBy },
        )
        protectedRunIds[dest.id] = newestCompleted?.id ?? null

        let afterId: string | undefined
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
                if (
                  !run ||
                  run.deletionClaim ||
                  run.storageTargetFingerprint !== fingerprint ||
                  hasLiveBackupVerification(run, config.heartbeatStaleMs, overrides.now ?? new Date())
                ) {
                  return 0
                }
                const partial = run.status === 'failed' || run.status === 'interrupted'
                if (!partial && run.status !== 'completed') return 0

                const expiresAt = run.retentionExpiresAt ?? (partial && run.finishedAt
                  ? resolveBackupRetentionExpiresAt(run.finishedAt, dest.retentionDays)
                  : null)
                if (!expiresAt || expiresAt >= now) return 0

                if (run.storagePrefix || run.engineBackupId) {
                  if (partial && (!run.recoveryWorkspace || !run.engineBackupId)) {
                    throw new BackupStorageError('delete_failed', 'Backup recovery volume could not be confirmed')
                  }
                  if (partial && run.engineBackupId) {
                    run.storagePrefix ??= storage.storagePrefixForBackup(run.engineBackupId)
                  }
                  await removeBackupArtifacts(tx, run, destConfig, partial, storage)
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
                destinationId: dest.id,
                err: error,
              })
              getTelemetryRuntime()?.reportError(error, { module: 'backups', code: 'backups.retention_delete_failed' })
            }
          }
          if (candidates.length < RETENTION_BATCH_SIZE) break
          afterId = candidates[candidates.length - 1].id
        }
      } finally {
        if (!overrideStorage) {
          await storage.close?.().catch((error: unknown) => {
            getTelemetryRuntime()?.reportError(error, {
              module: 'backups',
              code: 'backups.storage_close_failed',
              attributes: { destinationId: dest.id },
            })
          })
        }
      }
    }

    const defaultDestId = config.defaultDestinationId ?? activeDestinations[0]?.id
    const protectedRunId =
      (defaultDestId ? protectedRunIds[defaultDestId] : undefined) ??
      Object.values(protectedRunIds).find((id) => id !== null) ??
      null

    return {
      inspected,
      expired: expiredCount,
      protectedRunId,
      protectedRunIds,
      skippedUnconfigured: false,
    }
  } finally {
    await closeBackupConfigDrivers(config)
  }
}
