import fs from 'node:fs/promises'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { DataExitRun } from '../data/entities'
import { estimatePlan } from './estimator'
import { toEstimateSnapshot } from './estimateService'
import { resolveDataExitConfig, type DataExitRuntimeConfig } from './config'
import { DATA_EXIT_RUN_QUEUE, DATA_EXIT_STORAGE_PARTITION } from './constants'
import { createPartStorage, type PartStorage, type PartStorageDriver } from './partStorage'
import {
  claimRun,
  ensureRunItems,
  finalizeRun,
  isCancelRequested,
  loadCheckpoint,
  markRetrying,
  persistSeal,
  recordHeartbeat,
} from './runStore'
import type { RunRuntime, RunWorkerDeps, RunWorkerHooks, RunWorkerPorts } from './runWorker'
import { runScope } from './runWorker'
import {
  createAttachmentReader,
  createRowDecryptor,
  createStrategyContextFactory,
  describeEncryptionMaps,
  loadDataExitPlan,
} from './runtime'
import { DataExitError } from './tableJsonExporter'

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

export async function loadRunRuntime(container: AwilixContainer, run: DataExitRun, config: DataExitRuntimeConfig): Promise<RunRuntime> {
  const scope = runScope(run)
  const runtime = await loadDataExitPlan(container, { scope, moduleIds: run.moduleIds ?? null })
  const decrypt = createRowDecryptor(container, runtime.em)
  return {
    plan: runtime.plan,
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
    encryptionMaps: run.mode === 'encrypted' ? async () => describeEncryptionMaps(scope) : undefined,
    batchDelayMs: config.batchDelayMs,
  }
}

export async function freeWorkspaceBytes(dir: string): Promise<number> {
  const stats = await fs.statfs(dir)
  return Number(stats.bavail) * Number(stats.bsize)
}

export function createDbRunPorts(container: AwilixContainer, config: DataExitRuntimeConfig): RunWorkerPorts {
  const em = container.resolve('em') as EntityManager
  return {
    claim: (runId) => claimRun(em, runId, { maxParallelRuns: config.maxParallelRuns }),
    loadRuntime: (run) => loadRunRuntime(container, run, config),
    ensureItems: (run, plan) => ensureRunItems(em.fork(), run, plan),
    loadCheckpoint: (run) => loadCheckpoint(em.fork(), run),
    persistSeal: (runId, part, storageKey, checkpoint, leaseId) => persistSeal(em, runId, part, storageKey, checkpoint, leaseId),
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
  }
}

export function createRunWorkerDeps(container: AwilixContainer, hooks?: RunWorkerHooks): RunWorkerDeps {
  const config = resolveDataExitConfig()
  return {
    ports: createDbRunPorts(container, config),
    partStorage: createContainerPartStorage(container),
    config,
    hooks,
  }
}
