import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { resolveBackupConfig } from './config'
import { createBackupArtifactStorage, type BackupArtifactStorage } from './storage'

const logger = createLogger('backups').child({ component: 'retentionService' })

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
  if (!config.target && !overrides.storage) {
    logger.info('Skipping backup retention sweep because no backup target is configured')
    return { inspected: 0, expired: 0, protectedRunId: null, skippedUnconfigured: true }
  }

  const storage = overrides.storage ?? createBackupArtifactStorage(config.target!)
  const now = overrides.now ?? new Date()
  const em = container.resolve<EntityManager>('em')
  const fork = em.fork()

  // Load completed backups newest-first; index 0 is ALWAYS protected and never deleted.
  const completedRuns = await fork.find(
    BackupRun,
    { status: 'completed' },
    { orderBy: [{ finishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  )

  if (completedRuns.length === 0) {
    return { inspected: 0, expired: 0, protectedRunId: null, skippedUnconfigured: false }
  }

  const newestCompleted = completedRuns[0]
  let expiredCount = 0

  for (let i = 1; i < completedRuns.length; i++) {
    const candidate = completedRuns[i]
    if (!candidate.retentionExpiresAt) continue
    if (candidate.retentionExpiresAt.getTime() >= now.getTime()) continue

    try {
      if (candidate.storagePrefix) {
        await storage.deleteArtifact(candidate.storagePrefix)
      }
      candidate.status = 'expired'
      candidate.resumable = false
      await fork.flush()
      expiredCount += 1
    } catch (error) {
      logger.error('Failed to expire backup archive during retention sweep', {
        runId: candidate.id,
        err: error,
      })
      getTelemetryRuntime()?.reportError(error, { module: 'backups', code: 'backups.retention_delete_failed' })
    }
  }

  return {
    inspected: completedRuns.length,
    expired: expiredCount,
    protectedRunId: newestCompleted.id,
    skippedUnconfigured: false,
  }
}
