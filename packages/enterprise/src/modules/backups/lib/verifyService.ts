import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { emitBackupEvent } from '../events'
import { withBackupRunUpdateLock } from './archiveLock'
import { closeBackupConfigDrivers, loadBackupIdentities, resolveBackupConfig } from './config'
import { privateDirectory } from './engine/artifacts'
import { BackupError } from './engine/errors'
import type { ByteStream } from './engine/types'
import { verifyBackup } from './engine/verify'
import type { BackupVerifyJobPayload } from './runService'
import { reserveBackupVerification } from './verifyAttempt'
import { createBackupArtifactStorage, isRemoteBackupStorage, type BackupArtifactStorage } from './storage'
import { resolveRunDestination } from './storageTarget'

const logger = createLogger('backups').child({ component: 'verifyService' })

export type BackupSchemaInspector = (stream: ByteStream, sourceMajor: number) => Promise<void>

export interface ExecuteBackupVerifyOverrides {
  env?: NodeJS.ProcessEnv
  storage?: BackupArtifactStorage
  schemaInspector?: BackupSchemaInspector
  signal?: AbortSignal
}

export async function executeBackupVerify(
  container: AppContainer,
  payload: BackupVerifyJobPayload,
  overrides: ExecuteBackupVerifyOverrides = {},
): Promise<{ status: 'passed' | 'failed' | 'skipped'; runId: string; errorCode?: string }> {
  const em = container.resolve<EntityManager>('em')
  const config = await resolveBackupConfig(overrides.env ?? process.env)
  try {
    const claim = await withBackupRunUpdateLock(em, payload.runId, async (tx, run) => {
      if (!run || run.status !== 'completed' || run.deletionClaim || !run.manifestSha256 || !run.storagePrefix) {
        return null
      }
      const matchedDest = resolveRunDestination(config, run)
      if (!overrides.storage && run.storageTargetFingerprint && (!matchedDest || !matchedDest.target)) {
        return null
      }

      const now = new Date()
      let attemptId = run.verifyAttemptId
      if (payload.attemptId) {
        if (run.verifyStatus !== 'running' || attemptId !== payload.attemptId || run.verifyStartedAt) return null
      } else {
        if (attemptId) return null
        attemptId = reserveBackupVerification(run, now)
      }
      run.verifyStartedAt = now
      run.verifyHeartbeatAt = now
      await tx.flush()
      return {
        run,
        attemptId,
        manifestSha256: run.manifestSha256,
        storagePrefix: run.storagePrefix,
        target: matchedDest?.target ?? config.target,
      }
    })
    if (!claim) return { status: 'skipped', runId: payload.runId }
    const { run, attemptId, manifestSha256, storagePrefix, target } = claim
    const fence = {
      id: run.id,
      status: 'completed' as const,
      deletionClaim: null,
      verifyStatus: 'running' as const,
      verifyAttemptId: attemptId,
    }
    const abort = new AbortController()
    const signal = overrides.signal ? AbortSignal.any([overrides.signal, abort.signal]) : abort.signal

    const reportSideEffect = (code: string) => (error: unknown) =>
      reportTelemetryError(error, { module: 'backups', code, attributes: { runId: run.id } })

    let heartbeatInFlight: Promise<void> | null = null
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight) return
      heartbeatInFlight = em.fork().nativeUpdate(BackupRun, fence, { verifyHeartbeatAt: new Date() })
        .then((updated) => {
          if (updated === 0) abort.abort(new Error('[internal] Backup verification lease lost'))
        })
        .catch(reportSideEffect('backups.verify_heartbeat_failed'))
        .finally(() => { heartbeatInFlight = null })
    }, Math.min(config.heartbeatIntervalMs, Math.max(100, config.heartbeatStaleMs / 3)))
    heartbeat.unref()

    const audience = payload.tenantId && payload.userId
      ? { tenantId: payload.tenantId, recipientUserId: payload.userId }
      : {}

    let tempStagingDir: string | null = null
    let tempVerifyWorkspace: string | null = null
    let storage: BackupArtifactStorage | null = null

    try {
      if (!target && !overrides.storage) {
        throw new BackupError('BACKUP_TARGET_UNCONFIGURED', 3)
      }
      const identities = await loadBackupIdentities(config)
      if (!identities || identities.length === 0) {
        throw new BackupError('BACKUP_VERIFY_IDENTITY_MISSING', 3)
      }

      storage = overrides.storage ?? createBackupArtifactStorage(target!)
      const workspaceRoot = config.workspaceDir
      if (workspaceRoot) {
        await privateDirectory(workspaceRoot, true)
      }

      let artifactPath: string
      if (isRemoteBackupStorage(storage)) {
        if (!workspaceRoot) {
          throw new BackupError('BACKUP_WORKSPACE_UNCONFIGURED', 3)
        }
        tempStagingDir = await mkdtemp(join(workspaceRoot, `verify-artifact-${run.id.slice(0, 8)}-`))
        await privateDirectory(tempStagingDir, true)
        artifactPath = await storage.downloadArtifact(storagePrefix, tempStagingDir, signal)
      } else {
        artifactPath = await storage.downloadArtifact(storagePrefix, '', signal)
      }

      if (workspaceRoot) {
        tempVerifyWorkspace = await mkdtemp(join(workspaceRoot, `verify-work-${run.id.slice(0, 8)}-`))
        await privateDirectory(tempVerifyWorkspace, true)
      }

      const schemaInspector =
        overrides.schemaInspector ??
        tryResolve<BackupSchemaInspector>(container, 'backupSchemaInspector')

      await verifyBackup({
        artifact: artifactPath,
        trustedManifestSha256: manifestSha256,
        identities,
        workspace: tempVerifyWorkspace ?? undefined,
        binariesDir: config.binariesDir,
        schemaInspector,
        signal,
      })

      const verifiedAt = new Date()
      const updated = await em.fork().nativeUpdate(BackupRun, fence, {
        verifyStatus: 'passed',
        verifiedAt,
        verifyHeartbeatAt: null,
        updatedAt: verifiedAt,
      })
      if (updated === 0) return { status: 'skipped', runId: run.id }

      await emitBackupEvent('backups.verify.completed', {
        ...audience,
        runId: run.id,
        verifyStatus: 'passed',
        verifiedAt: verifiedAt.toISOString(),
      }).catch(reportSideEffect('backups.verify_completed_event_failed'))

      return { status: 'passed', runId: run.id }
    } catch (error) {
      const errorCode =
        error instanceof BackupError ? error.code.toLowerCase() : 'verify_failed'
      const verifiedAt = new Date()
      const updated = await em.fork().nativeUpdate(BackupRun, fence, {
        verifyStatus: 'failed',
        verifiedAt,
        verifyHeartbeatAt: null,
        updatedAt: verifiedAt,
      })
      if (updated === 0) return { status: 'skipped', runId: run.id }

      await emitBackupEvent('backups.verify.failed', {
        ...audience,
        runId: run.id,
        verifyStatus: 'failed',
        errorCode,
      }).catch(reportSideEffect('backups.verify_failed_event_failed'))

      logger.error('Offline backup verification failed', { runId: run.id, errorCode })
      reportTelemetryError(error, {
        module: 'backups',
        code: 'backups.verify_failed',
        attributes: { errorCode, runId: run.id },
      })
      return { status: 'failed', runId: run.id, errorCode }
    } finally {
      clearInterval(heartbeat)
      if (!overrides.storage) {
        await storage?.close?.().catch(() => undefined)
      }
      if (tempStagingDir) {
        await rm(tempStagingDir, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_artifact_cleanup_failed'))
      }
      if (tempVerifyWorkspace) {
        await rm(tempVerifyWorkspace, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_workspace_cleanup_failed'))
      }
    }
  } finally {
    await closeBackupConfigDrivers(config)
  }
}
