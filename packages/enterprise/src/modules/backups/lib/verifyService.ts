import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isBackupStorageDriverError } from '@open-mercato/shared/lib/backups/storage-driver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { emitBackupEvent } from '../events'
import { withBackupRunUpdateLock } from './archiveLock'
<<<<<<< HEAD
import { loadBackupIdentities, resolveBackupConfig } from './config'
import { privateDirectory } from './engine/artifacts'
=======
import { computeDefaultMaxDownloadBytes, mapDriverErrorToBackupError } from './storageDownload'
import { closeBackupConfigDrivers, loadBackupIdentities, resolveBackupConfig } from './config'
import { privateDirectory, readBoundedFile } from './engine/artifacts'
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
import { BackupError } from './engine/errors'
import { manifestSchema, type Manifest } from './engine/schemas'
import type { ByteStream } from './engine/types'
import { verifyBackup } from './engine/verify'
import type { BackupVerifyJobPayload } from './runService'
import { reserveBackupVerification } from './verifyAttempt'
<<<<<<< HEAD
import { createBackupArtifactStorage, isRemoteBackupStorage, type BackupArtifactStorage } from './storage'
import { backupTargetFingerprint } from './storageTarget'
=======
import {
  BackupStorageError,
  createBackupArtifactStorage,
  isRemoteBackupStorage,
  type BackupArtifactStorage,
} from './storage'
import { resolveRunDestination } from './storageTarget'
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

const DEFAULT_VERIFY_RESERVE_BYTES = 1024n * 1024n * 1024n
const MAX_VERIFY_MANIFEST_BYTES = 1024n * 1024n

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
  const activeFingerprint = config.target ? backupTargetFingerprint(config.target) : null
  const claim = await withBackupRunUpdateLock(em, payload.runId, async (tx, run) => {
    if (!run || run.status !== 'completed' || run.deletionClaim || !run.manifestSha256 || !run.storagePrefix) return null
    if (!overrides.storage && activeFingerprint && run.storageTargetFingerprint && run.storageTargetFingerprint !== activeFingerprint) {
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
    return { run, attemptId, manifestSha256: run.manifestSha256, storagePrefix: run.storagePrefix }
  })
  if (!claim) return { status: 'skipped', runId: payload.runId }
  const { run, attemptId, manifestSha256, storagePrefix } = claim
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

  try {
<<<<<<< HEAD
    if (!config.target && !overrides.storage) {
      throw new BackupError('BACKUP_TARGET_UNCONFIGURED', 3)
    }
    const identities = await loadBackupIdentities(config)
    if (!identities || identities.length === 0) {
      throw new BackupError('BACKUP_VERIFY_IDENTITY_MISSING', 3)
    }

    const storage = overrides.storage ?? createBackupArtifactStorage(config.target!)
    const workspaceRoot = config.workspaceDir
    if (workspaceRoot) {
      await privateDirectory(workspaceRoot, true)
    }

    let artifactPath: string
    if (isRemoteBackupStorage(storage)) {
      if (!workspaceRoot) {
        throw new BackupError('BACKUP_WORKSPACE_UNCONFIGURED', 3)
=======
    const claim = await withBackupRunUpdateLock(em, payload.runId, async (tx, run) => {
      if (!run || run.status !== 'completed' || run.deletionClaim || !run.manifestSha256 || !run.storagePrefix) {
        return null
      }
      const matchedDest = resolveRunDestination(config, run)
      const hasUsableTarget = Boolean(overrides.storage || matchedDest?.target)
      const now = new Date()
      let attemptId = run.verifyAttemptId
      if (payload.attemptId) {
        if (run.verifyStatus !== 'running' || attemptId !== payload.attemptId || run.verifyStartedAt) return null
      } else {
        if (!hasUsableTarget || attemptId) return null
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
        sizeBytes: run.sizeBytes?.toString() ?? null,
        target: matchedDest?.target ?? null,
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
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
<<<<<<< HEAD
=======
    if (!claim) return { status: 'skipped', runId: payload.runId }
    const { run, attemptId, manifestSha256, storagePrefix, sizeBytes, target } = claim
    const fence = {
      id: run.id,
      status: 'completed' as const,
      deletionClaim: null,
      verifyStatus: 'running' as const,
      verifyAttemptId: attemptId,
    }
    const abort = new AbortController()
    const signal = overrides.signal ? AbortSignal.any([overrides.signal, abort.signal]) : abort.signal
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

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

<<<<<<< HEAD
    logger.error('Offline backup verification failed', { runId: run.id, errorCode })
    reportTelemetryError(error, {
      module: 'backups',
      code: 'backups.verify_failed',
      attributes: { errorCode, runId: run.id },
    })
    return { status: 'failed', runId: run.id, errorCode }
=======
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
        const reserveBytes = config.reserveBytes ?? DEFAULT_VERIFY_RESERVE_BYTES
        let expectedCipherBytes: bigint | null =
          typeof sizeBytes === 'string' && /^\d+$/.test(sizeBytes) ? BigInt(sizeBytes) : null

        if (storage.downloadFile) {
          const preflightManifestPath = join(tempStagingDir, '.preflight-manifest.json')
          try {
            const downloadedManifest = await storage.downloadFile(storagePrefix, 'manifest.json', preflightManifestPath, {
              signal,
              maxDownloadBytes: MAX_VERIFY_MANIFEST_BYTES,
              reserveBytes,
            })
            if (!downloadedManifest) {
              throw new BackupError('BACKUP_MANIFEST_TRUST_FAILED', 4)
            }
            const manifestBytes = await readBoundedFile(preflightManifestPath, Number(MAX_VERIFY_MANIFEST_BYTES))
            const actualDigest = createHash('sha256').update(manifestBytes).digest('hex')
            const digestMatches =
              /^[a-f0-9]{64}$/.test(manifestSha256)
              && timingSafeEqual(Buffer.from(actualDigest, 'hex'), Buffer.from(manifestSha256, 'hex'))
            if (!digestMatches) {
              throw new BackupError('BACKUP_MANIFEST_TRUST_FAILED', 4)
            }
            let parsedManifest: Manifest
            try {
              parsedManifest = manifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')))
            } catch {
              throw new BackupError('BACKUP_MANIFEST_TRUST_FAILED', 4)
            }
            const manifestCipherBytes = BigInt(parsedManifest.totalCipherBytes)
            expectedCipherBytes =
              expectedCipherBytes !== null && expectedCipherBytes < manifestCipherBytes
                ? expectedCipherBytes
                : manifestCipherBytes
          } finally {
            await rm(preflightManifestPath, { force: true }).catch(reportSideEffect('backups.verify_manifest_cleanup_failed'))
          }
        } else if (expectedCipherBytes === null) {
          const manifest = await storage.readManifest(storagePrefix, signal)
          if (!manifest) {
            throw new BackupError('BACKUP_MANIFEST_TRUST_FAILED', 4)
          }
          expectedCipherBytes = BigInt(manifest.totalCipherBytes)
        }

        const maxDownloadBytes = computeDefaultMaxDownloadBytes(expectedCipherBytes)
        artifactPath = await storage.downloadArtifact(storagePrefix, tempStagingDir, {
          signal,
          maxDownloadBytes,
          reserveBytes,
        })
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
      const mappedError =
        error instanceof BackupError
          ? error
          : (isBackupStorageDriverError(error) || error instanceof BackupStorageError)
              && error.code === 'staging_limit_exceeded'
            ? mapDriverErrorToBackupError(error)
            : null
      const errorCode = mappedError ? mappedError.code.toLowerCase() : 'verify_failed'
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
        await storage?.close?.().catch(reportSideEffect('backups.storage_close_failed'))
      }
      if (tempStagingDir) {
        await rm(tempStagingDir, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_artifact_cleanup_failed'))
      }
      if (tempVerifyWorkspace) {
        await rm(tempVerifyWorkspace, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_workspace_cleanup_failed'))
      }
    }
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
  } finally {
    clearInterval(heartbeat)
    if (tempStagingDir) {
      await rm(tempStagingDir, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_artifact_cleanup_failed'))
    }
    if (tempVerifyWorkspace) {
      await rm(tempVerifyWorkspace, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_workspace_cleanup_failed'))
    }
  }
}
