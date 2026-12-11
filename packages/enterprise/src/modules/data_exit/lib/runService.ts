import fs from 'node:fs/promises'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import type { AttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { DataExitRun } from '../data/entities'
import { estimatePlan } from './estimator'
import { toEstimateSnapshot } from './estimateService'
import { resolveDataExitConfig, type DataExitRuntimeConfig } from './config'
import { DATA_EXIT_RUN_QUEUE, DATA_EXIT_STORAGE_PARTITION } from './constants'
import { createPartStorage, type PartStorage, type PartStorageDriver } from './partStorage'
import {
  claimRun,
  DATA_EXIT_LEASE_LOST,
  deletePendingPartUpload,
  ensureRunItems,
  finalizeRun,
  isCancelRequested,
  loadCheckpoint,
  markRetrying,
  persistSeal,
  recordHeartbeat,
  registerPartUpload,
} from './runStore'
import type { RunRuntime, RunWorkerDeps, RunWorkerHooks, RunWorkerPorts } from './runWorker'
import { runScope } from './runWorker'
import {
  createAttachmentReader,
  createRowDecryptor,
  createStrategyContextFactory,
  loadDataExitPlan,
} from './runtime'
import { DataExitError } from './tableJsonExporter'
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

type StorageFactory = {
  resolveForPartition(partitionCode: string, scope?: { tenantId: string; organizationId: string }): Promise<PartStorageDriver>
}

export async function ensureDataExitPartition(em: EntityManager): Promise<void> {
  const fork = em.fork()
  const existing = await fork.findOne(AttachmentPartition, { code: DATA_EXIT_STORAGE_PARTITION, tenantId: null, organizationId: null })
  if (existing) return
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
  await fork.flush()
}

export function createContainerPartStorage(container: AwilixContainer): PartStorage {
  const em = container.resolve('em') as EntityManager
  let partitionReady = false
  return createPartStorage({
    warn: (message) => logger.warn(message),
    async resolveDriver(scope: DataExitScope) {
      const factory = tryResolve<StorageFactory>(container, 'storageDriverFactory')
      if (!factory) throw new DataExitError('storage_unavailable')
      if (!partitionReady) {
        await ensureDataExitPartition(em)
        partitionReady = true
      }
      const storageScope = scope.organizationId ? { tenantId: scope.tenantId, organizationId: scope.organizationId } : undefined
      return factory.resolveForPartition(DATA_EXIT_STORAGE_PARTITION, storageScope)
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
  const runtime = await loadDataExitPlan(container, { scope, moduleIds: run.moduleIds ?? null })
  const decrypt = createRowDecryptor(container, runtime.em)
  const archivePassword = await resolveRunArchivePassword(runtime.em, run)
  return {
    plan: runtime.plan,
    archivePassword,
    exec: runtime.exec,
    decrypt,
    strategyContext: createStrategyContextFactory({
      container,
      em: runtime.em,
      exec: runtime.exec,
      plan: runtime.plan,
      scope,
      mode: run.mode,
      decrypt,
    }),
    readAttachment: run.includeFiles ? createAttachmentReader(container) : undefined,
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
      const registry = buildSubjectPrivacyRegistry()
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
