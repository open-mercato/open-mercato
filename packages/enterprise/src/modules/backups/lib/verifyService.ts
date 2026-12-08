import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../data/entities'
import { emitBackupEvent } from '../events'
import { loadBackupIdentities, resolveBackupConfig } from './config'
import { privateDirectory } from './engine/artifacts'
import { BackupError } from './engine/errors'
import type { ByteStream } from './engine/types'
import { verifyBackup } from './engine/verify'
import type { BackupVerifyJobPayload } from './runService'
import { createBackupArtifactStorage, type BackupArtifactStorage } from './storage'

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
  const fork = em.fork()
  const run = await fork.findOne(BackupRun, { id: payload.runId })
  if (!run || run.status !== 'completed' || !run.manifestSha256 || !run.storagePrefix) {
    logger.warn('Skipping verification because backup run is not verifiable', {
      runId: payload.runId,
      status: run?.status ?? 'missing',
    })
    return { status: 'skipped', runId: payload.runId }
  }

  const config = await resolveBackupConfig(overrides.env ?? process.env)
  run.verifyStatus = 'running'
  await fork.flush()

  const reportSideEffect = (code: string) => (error: unknown) =>
    reportTelemetryError(error, { module: 'backups', code, attributes: { runId: run.id } })

  let tempStagingDir: string | null = null
  let tempVerifyWorkspace: string | null = null

  try {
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
    if (storage.kind === 's3') {
      if (!workspaceRoot) {
        throw new BackupError('BACKUP_WORKSPACE_UNCONFIGURED', 3)
      }
      tempStagingDir = await mkdtemp(join(workspaceRoot, `verify-artifact-${run.id.slice(0, 8)}-`))
      await privateDirectory(tempStagingDir, true)
      artifactPath = await storage.downloadArtifact(run.storagePrefix, tempStagingDir, overrides.signal)
    } else {
      artifactPath = await storage.downloadArtifact(run.storagePrefix, '', overrides.signal)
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
      trustedManifestSha256: run.manifestSha256,
      identities,
      workspace: tempVerifyWorkspace ?? undefined,
      binariesDir: config.binariesDir,
      schemaInspector,
      signal: overrides.signal,
    })

    const verifiedAt = new Date()
    const passFork = em.fork()
    const passedRow = await passFork.findOneOrFail(BackupRun, { id: run.id })
    passedRow.verifyStatus = 'passed'
    passedRow.verifiedAt = verifiedAt
    await passFork.flush()

    const audience: Record<string, string> = {}
    if (payload.tenantId) audience.tenantId = payload.tenantId
    if (payload.userId) audience.recipientUserId = payload.userId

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
    const failFork = em.fork()
    const failedRow = await failFork.findOne(BackupRun, { id: run.id })
    if (failedRow) {
      // Spec: run keeps status = 'completed', verify_status = 'failed'
      failedRow.verifyStatus = 'failed'
      failedRow.verifiedAt = verifiedAt
      await failFork.flush()
    }

    const audience: Record<string, string> = {}
    if (payload.tenantId) audience.tenantId = payload.tenantId
    if (payload.userId) audience.recipientUserId = payload.userId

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
    if (tempStagingDir) {
      await rm(tempStagingDir, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_artifact_cleanup_failed'))
    }
    if (tempVerifyWorkspace) {
      await rm(tempVerifyWorkspace, { recursive: true, force: true }).catch(reportSideEffect('backups.verify_workspace_cleanup_failed'))
    }
  }
}
