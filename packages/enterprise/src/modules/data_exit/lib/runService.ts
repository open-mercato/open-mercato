import fs from 'node:fs/promises'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { isAttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import type { AttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import { DataExitRun, DataExitRunItem } from '../data/entities'
import { emitDataExitEvent } from '../events'
import { estimatePlan } from './estimator'
import { toEstimateSnapshot } from './estimateService'
import { resolveDataExitConfig, type DataExitRuntimeConfig } from './config'
import { DATA_EXIT_RUN_QUEUE, DATA_EXIT_STORAGE_PARTITION } from './constants'
import { createPartStorage, resolveArchiveStorageDriver, type ArchiveStorageFactory, type PartStorage } from './partStorage'
import {
  claimRun,
  DATA_EXIT_LEASE_LOST,
  deletePendingPartUpload,
  ensureRunItems,
  erasureOwnerReceiptTransaction,
  finalizeErasureRun,
  finalizeRun,
  isCancelRequested,
  loadCheckpoint,
  markRetrying,
  beginErasureEffects,
  persistErasureCheckpoint,
  persistSeal,
  recordHeartbeat,
  registerPartUpload,
} from './runStore'
import type { RunRuntime, RunWorkerDeps, RunWorkerHooks, RunWorkerPorts } from './runWorker'
import { runScope } from './runWorker'
import {
  createAttachmentReader,
  createExternalObjectReader,
  createRowDecryptor,
  createStrategyContextFactory,
  loadDataExitPlan,
} from './runtime'
import { runProfile } from './gdprReturn'
import { DataExitError } from './tableJsonExporter'
import { recordSubjectErasureDsrAction } from './subjectAudit'
import { buildErasurePlanItems, executeSubjectErasure } from './subjectErasureExecutor'
import { verifyWorkerAuthUserErasureTargets } from './subjectErasureUserGuard'
import { requiredFeaturesForRun } from './erasureFeatures'
import { buildSubjectPlanItems, executeSubjectExport } from './subjectExecutor'
import { buildSubjectPrivacyRegistry, resolvePrivacyHandler } from './subjectRegistry'

const logger = createLogger('enterprise:data_exit')

export type DataExitRunJobPayload = { runId: string }

let runQueue: Queue<DataExitRunJobPayload> | null = null

export function getDataExitRunQueue(): Queue<DataExitRunJobPayload> {
  runQueue ??= createModuleQueue<DataExitRunJobPayload>(DATA_EXIT_RUN_QUEUE, { concurrency: 1 })
  return runQueue
}

export async function enqueueDataExitRun(runId: string, delayMs?: number): Promise<void> {
  await getDataExitRunQueue().enqueue({ runId }, { jobType: 'data_exit.run', ...(delayMs ? { delayMs } : {}) })
}

export async function ensureDataExitPartition(em: EntityManager): Promise<void> {
  const fork = em.fork()
  const existing = await fork.findOne(AttachmentPartition, { code: DATA_EXIT_STORAGE_PARTITION, tenantId: null, organizationId: null })
  if (existing) {
    if (existing.isPublic === true) {
      throw new DataExitError('storage_unavailable', 'Data exit storage partition must remain private')
    }
    return
  }
  fork.persist(
    fork.create(AttachmentPartition, {
      code: DATA_EXIT_STORAGE_PARTITION,
      title: 'Data exit archives',
      description: 'Private ZIP parts produced by data exit runs. Never public; downloaded only through the data exit API.',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: false,
    }),
  )
  try {
    await fork.flush()
  } catch (error) {
    if (error instanceof UniqueConstraintViolationException || isUniqueViolation(error)) {
      const raced = await em.fork().findOne(AttachmentPartition, { code: DATA_EXIT_STORAGE_PARTITION, tenantId: null, organizationId: null })
      if (raced) {
        if (raced.isPublic === true) {
          throw new DataExitError('storage_unavailable', 'Data exit storage partition must remain private')
        }
        return
      }
    }
    throw error
  }
}

export function createContainerPartStorage(container: AwilixContainer): PartStorage {
  const em = container.resolve('em') as EntityManager
  let partitionReady = false
  return createPartStorage({
    warn: (message) => logger.warn(message),
    async resolveDriver() {
      const factory = tryResolve<ArchiveStorageFactory>(container, 'storageDriverFactory')
      if (!factory) throw new DataExitError('storage_unavailable')
      if (!partitionReady) {
        await ensureDataExitPartition(em)
        partitionReady = true
      }
      try {
        return await resolveArchiveStorageDriver(factory)
      } catch (error) {
        if (isAttachmentStorageConfigurationError(error) || isStorageDriverError(error)) {
          throw new DataExitError('storage_unavailable', '[internal] Data exit storage provider unavailable')
        }
        throw error
      }
    },
  })
}

async function resolveRunArchivePassword(
  em: EntityManager,
  run: DataExitRun,
  decryptedRun?: DataExitRun | null,
): Promise<string | null> {
  if (!run.archiveEncrypted) return null
  const loaded =
    decryptedRun !== undefined
      ? decryptedRun
      : await findOneWithDecryption(
          em.fork(),
          DataExitRun,
          { id: run.id },
          undefined,
          { tenantId: run.tenantId, organizationId: run.organizationId ?? undefined },
        )
  const password = loaded?.archivePassword ?? null
  if (!password || looksLikeEncryptedPayload(password)) {
    throw new DataExitError('encryption_key_unavailable', 'Archive password could not be decrypted')
  }
  return password
}

export async function loadRunRuntime(container: AwilixContainer, run: DataExitRun, config: DataExitRuntimeConfig): Promise<RunRuntime> {
  const scope = runScope(run)
  const profile = runProfile(run)
  const runtime = await loadDataExitPlan(container, {
    scope,
    profile,
    mode: run.mode,
    includeFiles: run.includeFiles,
    moduleIds: run.moduleIds ?? null,
  })
  const decrypt = createRowDecryptor(container, runtime.em)
  const archivePassword = await resolveRunArchivePassword(runtime.em, run)
  const strategyContext = createStrategyContextFactory({
    container,
    em: runtime.em,
    exec: runtime.exec,
    plan: runtime.plan,
    scope,
    mode: run.mode,
    decrypt,
  })
  return {
    plan: runtime.plan,
    archivePassword,
    em: runtime.em,
    exec: runtime.exec,
    decrypt,
    strategyContext,
    externalObjectContext: (signal) => strategyContext(null, null, signal),
    readAttachment: run.includeFiles ? createAttachmentReader(container) : undefined,
    readExternalObject: run.includeFiles ? createExternalObjectReader(container) : undefined,
    encryptionMaps: run.mode === 'encrypted' ? async () => runtime.encryptionMaps : undefined,
    batchDelayMs: config.batchDelayMs,
  }
}

export async function freeWorkspaceBytes(dir: string): Promise<number> {
  const stats = await fs.statfs(dir)
  return Number(stats.bavail) * Number(stats.bsize)
}

export function createDbRunPorts(container: AwilixContainer, config: DataExitRuntimeConfig): RunWorkerPorts {
  const em = container.resolve('em') as EntityManager
  const storage = createContainerPartStorage(container)
  return {
    claim: (runId) => claimRun(em, runId, { maxParallelRuns: config.maxParallelRuns, config }),
    loadRuntime: (run) => loadRunRuntime(container, run, config),
    ensureItems: (run, plan) => ensureRunItems(em.fork(), run, plan),
    loadCheckpoint: (run) => loadCheckpoint(em.fork(), run),
    async storeSeal(run, part, checkpoint) {
      if (!run.leaseId) throw new DataExitError(DATA_EXIT_LEASE_LOST)
      const scope = runScope(run)
      const { storageKey, upload } = await storage.prepareUpload(run.id, scope, part, run.leaseId)
      await registerPartUpload(em, run.id, storageKey, run.leaseId)
      try {
        await persistSeal(em, run.id, part, storageKey, checkpoint, run.leaseId, upload)
      } catch (error) {
        try {
          await deletePendingPartUpload(em, run.id, storageKey, () => storage.removePending(scope, storageKey))
        } catch (cleanupError) {
          logger.warn('Data Exit part removal deferred to expiry', { err: cleanupError, runId: run.id })
          getTelemetryRuntime()?.reportError(cleanupError, { module: 'data_exit', code: 'data_exit.part_cleanup_failed' })
        }
        throw error
      }
    },
    heartbeat: (runId, totals, leaseId) => recordHeartbeat(em, runId, totals, leaseId),
    isCancelRequested: (runId) => isCancelRequested(em, runId),
    markRetrying: (runId, errorCode, leaseId) => markRetrying(em, runId, errorCode, leaseId),
    finalize: (runId, input) => finalizeRun(em, runId, input),
    freeBytes: freeWorkspaceBytes,
    async recordEstimate(run, runtime) {
      const result = await estimatePlan({
        exec: runtime.exec,
        plan: runtime.plan,
        scope: runScope(run),
        includeFiles: run.includeFiles,
        partSizeBytes: Number(run.partSizeBytes),
        strategyContext: () => runtime.strategyContext(null as never, null, new AbortController().signal),
      })
      const snapshot = toEstimateSnapshot(result)
      const fork = em.fork()
      const stored = await fork.findOne(DataExitRun, { id: run.id })
      if (stored) {
        stored.estimate = snapshot
        await fork.flush()
      }
      run.estimate = snapshot
    },
    async executeSubject(run, ctx) {
      const scope = runScope(run)
      for (const storageKey of run.checkpoint?.pendingPartUploads ?? []) {
        await deletePendingPartUpload(em, run.id, storageKey, () => storage.removePending(scope, storageKey))
      }
      const decryptedRun = await findOneWithDecryption(
        em.fork(),
        DataExitRun,
        { id: run.id },
        undefined,
        { tenantId: run.tenantId, organizationId: run.organizationId ?? undefined },
      )
      const subjectRequest = decryptedRun?.subjectRequest ?? run.subjectRequest
      if (!subjectRequest || !Array.isArray(subjectRequest.subjects) || subjectRequest.subjects.length === 0) {
        throw new DataExitError('invalid_subject_request', 'Subject export run is missing subject request payload')
      }
      const archivePassword = await resolveRunArchivePassword(em, run, decryptedRun)
      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: em,
        container,
        requireOrmMetadata: true,
      })
      const planItems = buildSubjectPlanItems(registry, subjectRequest.subjects)
      await ensureRunItems(em.fork(), run, { items: planItems })
      const attachmentService = tryResolve<AttachmentService>(container, 'attachmentService')
      return executeSubjectExport(
        {
          runId: run.id,
          scope,
          subjectRequest,
          includeFiles: run.includeFiles,
          partSizeBytes: Number(run.partSizeBytes),
          workspaceDir: ctx.workspaceDir,
          registry,
          archivePassword,
          resume: ctx.resume,
        },
        {
          resolveHandler: (dataClass) => resolvePrivacyHandler(container, dataClass),
          readAttachmentsByIds: attachmentService?.readByIds
            ? (privacyScope, ids) => attachmentService.readByIds!(privacyScope, ids)
            : undefined,
          onSeal: ctx.onSeal,
          onProgress: ctx.onProgress,
          isCancelled: ctx.isCancelled,
          now: ctx.now,
        },
      )
    },
    async executeErasure(run, ctx) {
      const decryptedRun = await findOneWithDecryption(
        em.fork(),
        DataExitRun,
        { id: run.id },
        undefined,
        { tenantId: run.tenantId, organizationId: run.organizationId ?? undefined },
      )
      const subjectRequest = decryptedRun?.subjectRequest ?? run.subjectRequest ?? null
      const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: em,
        container,
        requireOrmMetadata: true,
      })
      const planItems = buildErasurePlanItems(registry)
      await ensureRunItems(em.fork(), run, { items: planItems })
      const existingItems = await em
        .fork()
        .find(DataExitRunItem, { runId: run.id, deletedAt: null }, { orderBy: { position: 'asc' } })

      const mode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
      const policy = run.erasurePolicy ?? 'strict'
      const identifierKinds = Array.from(
        new Set((subjectRequest?.identifiers ?? []).map((entry) => entry.kind)),
      ).sort((a, b) => a.localeCompare(b))
      const subjectCount = subjectRequest?.subjects?.length ?? 0

      await recordSubjectErasureDsrAction(container, {
        action: 'started',
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        actorUserId: run.requestedByUserId ?? null,
        resourceId: run.id,
        mode,
        policy,
        via: 'api',
        identifierKinds,
        subjectCount,
      })

      const execution = await executeSubjectErasure(
        {
          run,
          subjectRequest,
          registry,
          existingItems,
          existingCheckpoint: run.erasureCheckpoint ?? null,
          via: 'api',
        },
        {
          container,
          now: ctx.now,
          config,
          verifyPreflightTargets: () =>
            verifyWorkerAuthUserErasureTargets({
              container,
              em,
              tenantId: run.tenantId,
              organizationId: run.organizationId ?? null,
              requestedByUserId: run.requestedByUserId ?? null,
              submittedByActorId: subjectRequest?.submittedByActorId ?? null,
              submittedByIsApiKey: subjectRequest?.submittedByIsApiKey,
              approvedByUserId: run.approvedByUserId ?? null,
              subjects: subjectRequest?.subjects,
              subjectKeys: Array.isArray(run.subjectKeys) ? run.subjectKeys : undefined,
              identifiers: subjectRequest?.identifiers,
              requiredFeatures: requiredFeaturesForRun(run),
            }),
          beginEffects: async (checkpoint) => {
            const started = await beginErasureEffects(em, run.id, checkpoint, ctx.leaseId)
            if (started) checkpoint.effectsStarted = true
            return started
          },
          ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, run.id, ctx.leaseId, receiptId),
          onCheckpoint: async ({ checkpoint, items, progress }) => {
            await persistErasureCheckpoint(em, run.id, {
              checkpoint,
              items,
              leaseId: ctx.leaseId,
              now: ctx.now(),
            })
            const recordsDone = items.reduce((acc, item) => acc + item.recordsDone, 0)
            await ctx.onProgress({
              recordsDone,
              filesDone: checkpoint.filesToDelete.length,
              bytesDone: 0,
              partsSealed: 0,
              currentItem: progress.currentClass,
            })
          },
        },
      )

      const finishedRun = await finalizeErasureRun(em, run.id, {
        status: execution.status,
        items: execution.items,
        checkpoint: execution.checkpoint,
        scrubbedSubjectRequest: execution.scrubbedSubjectRequest,
        report: execution.report,
        reportExpiresAt: execution.reportExpiresAt,
        errorCode: execution.errorCode,
        leaseId: ctx.leaseId,
        now: ctx.now(),
      })

      await recordSubjectErasureDsrAction(container, {
        action: finishedRun.status === 'cancelled' ? 'cancelled' : execution.status,
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        actorUserId: run.requestedByUserId ?? null,
        resourceId: run.id,
        mode,
        policy,
        via: 'api',
        identifierKinds,
        subjectCount,
        deleted: execution.totals.deleted,
        anonymized: execution.totals.anonymized,
        retained: execution.totals.retained,
        blockerCount: execution.blockers.length,
        certificateSha256: execution.report?.certificateSha256 ?? null,
      })

      try {
        if (execution.status === 'completed' && execution.report) {
          await emitDataExitEvent(
            'data_exit.subject_erasure.completed',
            {
              runId: run.id,
              tenantId: run.tenantId,
              organizationId: run.organizationId ?? null,
              status: execution.status,
              mode,
              policy,
              subjects: execution.report.subjects,
              deleted: execution.totals.deleted,
              anonymized: execution.totals.anonymized,
              retained: execution.totals.retained,
              certificateSha256: execution.report.certificateSha256,
            },
            { persistent: true, tenantId: run.tenantId, organizationId: run.organizationId ?? null },
          )
        } else if (execution.status === 'incomplete') {
          const incompleteClasses = execution.items
            .filter((item) => item.status === 'incomplete' || item.status === 'failed' || item.status === 'queued')
            .map((item) => item.classId)
          await emitDataExitEvent(
            'data_exit.subject_erasure.incomplete',
            {
              runId: run.id,
              tenantId: run.tenantId,
              organizationId: run.organizationId ?? null,
              status: execution.status,
              mode,
              deleted: execution.totals.deleted,
              anonymized: execution.totals.anonymized,
              retained: execution.totals.retained,
              incompleteCount: incompleteClasses.length,
              incompleteClasses,
            },
            { persistent: true, tenantId: run.tenantId, organizationId: run.organizationId ?? null },
          )
        }
      } catch (eventError) {
        logger.warn('Failed to emit subject erasure lifecycle event', { err: eventError, runId: run.id })
        getTelemetryRuntime()?.reportError(eventError, {
          module: 'data_exit',
          code: 'data_exit.erasure_event_failed',
        })
      }

      return {
        status: finishedRun.status === 'cancelled' ? 'cancelled' : execution.status,
        finishedRun,
        errorCode: finishedRun.errorCode ?? null,
      }
    },
  }
}

export function createRunWorkerDeps(container: AwilixContainer, hooks?: RunWorkerHooks): RunWorkerDeps {
  const config = resolveDataExitConfig()
  return {
    ports: createDbRunPorts(container, config),
    config,
    hooks,
  }
}
