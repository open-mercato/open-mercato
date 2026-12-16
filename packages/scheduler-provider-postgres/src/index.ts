import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  SchedulerTriggerProviderError,
  type SchedulerActiveClockCallbacks,
  type SchedulerProviderNextRun,
  type SchedulerScheduleRef,
  type SchedulerTimingChange,
  type SchedulerTriggerHealthSnapshot,
  type SchedulerTriggerProvider,
  type SchedulerTriggerProviderDefinition,
} from '@open-mercato/scheduler/trigger-provider'
import packageJson from '../package.json' with { type: 'json' }

export const POSTGRES_TRIGGER_PROVIDER_ID = 'open-mercato/postgres' as const
export const POSTGRES_TRIGGER_PACKAGE_VERSION = packageJson.version

const logger = createLogger('scheduler').child({ component: 'trigger-provider-postgres' })

const postgresFailureMessages = {
  'scheduler.postgres_tick_failed': '[internal] PostgreSQL scheduler controller tick failed',
  'scheduler.postgres_heartbeat_failed': '[internal] Failed to write PostgreSQL scheduler heartbeat',
} as const

function reportPostgresFailure(code: keyof typeof postgresFailureMessages, errorCode?: string): void {
  try {
    getTelemetryRuntime()?.reportError(new Error(postgresFailureMessages[code]), {
      module: 'scheduler',
      code,
      attributes: { providerId: POSTGRES_TRIGGER_PROVIDER_ID, errorCode },
    })
  } catch {
    // A telemetry provider failure must not interrupt the controller loop.
  }
}

export interface PostgresSchedulerTriggerSettings {
  deploymentId?: string
  processInstanceId?: string
  pollIntervalMs?: number
  batchSize?: number
  leaseMs?: number
  maxPublishAttempts?: number
  staleClaimMs?: number
  heartbeatIntervalMs?: number
  maxHeartbeatAgeMs?: number
  maxPendingAgeMs?: number
  pruneIntervalMs?: number
  settledRetentionMs?: number
  heartbeatExpiryMs?: number
  pruneBatchSize?: number
}

const positiveInt = z.number().int().positive()

const settingsSchema = z.object({
  deploymentId: z.string().trim().min(1).max(128),
  processInstanceId: z.string().trim().min(1).max(128),
  pollIntervalMs: positiveInt.min(50).max(300_000),
  batchSize: positiveInt.min(1).max(500),
  leaseMs: positiveInt.min(1_000).max(600_000),
  maxPublishAttempts: positiveInt.min(1).max(50),
  staleClaimMs: positiveInt.min(5_000).max(86_400_000),
  heartbeatIntervalMs: positiveInt.min(500).max(300_000),
  maxHeartbeatAgeMs: positiveInt.min(1_000).max(600_000),
  maxPendingAgeMs: positiveInt.min(1_000).max(3_600_000),
  pruneIntervalMs: positiveInt.min(1_000).max(86_400_000),
  settledRetentionMs: positiveInt.min(60_000).max(365 * 86_400_000),
  heartbeatExpiryMs: positiveInt.min(5_000).max(30 * 86_400_000),
  pruneBatchSize: positiveInt.min(1).max(5_000),
})

type ResolvedPostgresSettings = z.infer<typeof settingsSchema>

function readOptionalEnvInt(env: Record<string, string | undefined>, key: string): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      `[internal] Invalid numeric scheduler PostgreSQL trigger setting: ${key}.`,
      { providerId: POSTGRES_TRIGGER_PROVIDER_ID },
    )
  }
  return parsed
}

function resolveSettings(
  rawSettings: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedPostgresSettings {
  if (rawSettings !== undefined && (typeof rawSettings !== 'object' || rawSettings === null || Array.isArray(rawSettings))) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      '[internal] PostgreSQL scheduler trigger provider settings must be an object.',
      { providerId: POSTGRES_TRIGGER_PROVIDER_ID },
    )
  }
  const input = (rawSettings ?? {}) as PostgresSchedulerTriggerSettings

  const candidate = {
    deploymentId: input.deploymentId ?? env.OM_SCHEDULER_DEPLOYMENT_ID?.trim() ?? 'default',
    processInstanceId: input.processInstanceId ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
    pollIntervalMs: input.pollIntervalMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_POLL_INTERVAL_MS') ?? 1_000,
    batchSize: input.batchSize ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_BATCH_SIZE') ?? 50,
    leaseMs: input.leaseMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_LEASE_MS') ?? 30_000,
    maxPublishAttempts: input.maxPublishAttempts ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_MAX_PUBLISH_ATTEMPTS') ?? 5,
    staleClaimMs: input.staleClaimMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_STALE_CLAIM_MS') ?? 300_000,
    heartbeatIntervalMs: input.heartbeatIntervalMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_HEARTBEAT_INTERVAL_MS') ?? 10_000,
    maxHeartbeatAgeMs: input.maxHeartbeatAgeMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_MAX_HEARTBEAT_AGE_MS') ?? 30_000,
    maxPendingAgeMs: input.maxPendingAgeMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_MAX_PENDING_AGE_MS') ?? 60_000,
    pruneIntervalMs: input.pruneIntervalMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_PRUNE_INTERVAL_MS') ?? 300_000,
    settledRetentionMs: input.settledRetentionMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_SETTLED_RETENTION_MS') ?? 7 * 24 * 60 * 60 * 1_000,
    heartbeatExpiryMs: input.heartbeatExpiryMs ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_HEARTBEAT_EXPIRY_MS') ?? 60 * 60 * 1_000,
    pruneBatchSize: input.pruneBatchSize ?? readOptionalEnvInt(env, 'OM_SCHEDULER_PG_PRUNE_BATCH_SIZE') ?? 500,
  }

  const parsed = settingsSchema.safeParse(candidate)
  if (!parsed.success) {
    throw new SchedulerTriggerProviderError(
      'invalid_configuration',
      '[internal] Invalid PostgreSQL scheduler trigger provider settings.',
      { providerId: POSTGRES_TRIGGER_PROVIDER_ID },
    )
  }
  return parsed.data
}

function sanitizeTickErrorCode(error: unknown): string {
  if (error instanceof SchedulerTriggerProviderError) return error.code
  return 'controller_tick_failed'
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createPostgresSchedulerTriggerProvider(
  rawSettings?: PostgresSchedulerTriggerSettings,
  env: Record<string, string | undefined> = process.env,
): SchedulerTriggerProvider {
  const settings = resolveSettings(rawSettings, env)
  let internalAbort: AbortController | null = null
  let loopPromise: Promise<void> | null = null
  let lastHeartbeatAt = 0
  let lastPruneAt = 0
  let lastReconcileAt = 0

  async function runTick(
    callbacks: SchedulerActiveClockCallbacks,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return

    let oldestPendingAt: Date | null = null
    let pendingCount = 0
    let attentionRequiredCount = 0
    let unclaimedCount: number | undefined
    let oldestUnclaimedAt: Date | null | undefined
    let lastErrorCode: string | null = null

    try {
      await callbacks.reserveDueOccurrences({
        batchSize: settings.batchSize,
        leaseOwner: settings.processInstanceId,
        signal,
      })

      if (signal.aborted) return

      const publishResult = await callbacks.publishPendingOccurrences({
        batchSize: settings.batchSize,
        leaseOwner: settings.processInstanceId,
        leaseMs: settings.leaseMs,
        maxAttempts: settings.maxPublishAttempts,
        signal,
      })
      oldestPendingAt = publishResult.oldestPendingAt
      pendingCount = publishResult.pendingCount
      attentionRequiredCount = publishResult.attentionRequiredCount
      unclaimedCount = publishResult.unclaimedCount
      oldestUnclaimedAt = publishResult.oldestUnclaimedAt
      lastErrorCode = publishResult.lastErrorCode ?? null

      const now = Date.now()
      if (!signal.aborted && callbacks.reconcileStaleClaims && now - lastReconcileAt >= settings.heartbeatIntervalMs) {
        const reconciled = await callbacks.reconcileStaleClaims({
          staleAfterMs: settings.staleClaimMs,
          signal,
        })
        lastReconcileAt = now
        if (reconciled.attentionMarkedCount > 0) {
          attentionRequiredCount += reconciled.attentionMarkedCount
        }
      }

      if (!signal.aborted && callbacks.pruneOperationalState && now - lastPruneAt >= settings.pruneIntervalMs) {
        await callbacks.pruneOperationalState({
          settledRetentionMs: settings.settledRetentionMs,
          heartbeatExpiryMs: settings.heartbeatExpiryMs,
          batchSize: settings.pruneBatchSize,
          signal,
        })
        lastPruneAt = now
      }
    } catch (error) {
      if (signal.aborted) return
      lastErrorCode = sanitizeTickErrorCode(error)
      logger.warn('PostgreSQL scheduler controller tick failed', {
        providerId: POSTGRES_TRIGGER_PROVIDER_ID,
        errorCode: lastErrorCode,
      })
      reportPostgresFailure('scheduler.postgres_tick_failed', lastErrorCode)
    }

    const now = Date.now()
    const shouldWriteHeartbeat =
      lastHeartbeatAt === 0
      || lastErrorCode !== null
      || attentionRequiredCount > 0
      || now - lastHeartbeatAt >= settings.heartbeatIntervalMs

    if (!signal.aborted && shouldWriteHeartbeat) {
      try {
        await callbacks.recordHeartbeat({
          deploymentId: settings.deploymentId,
          providerId: POSTGRES_TRIGGER_PROVIDER_ID,
          processInstanceId: settings.processInstanceId,
          oldestPendingAt,
          pendingCount,
          attentionRequiredCount,
          ...(unclaimedCount !== undefined ? { unclaimedCount, oldestUnclaimedAt } : {}),
          lastErrorCode,
          signal,
        })
        lastHeartbeatAt = now
      } catch {
        logger.warn('Failed to write PostgreSQL scheduler heartbeat', {
          providerId: POSTGRES_TRIGGER_PROVIDER_ID,
        })
        reportPostgresFailure('scheduler.postgres_heartbeat_failed')
      }
    }
  }

  async function stopLoop(): Promise<void> {
    if (internalAbort && !internalAbort.signal.aborted) {
      internalAbort.abort()
    }
    if (loopPromise) {
      try {
        await loopPromise
      } finally {
        loopPromise = null
        internalAbort = null
      }
    }
  }

  return {
    id: POSTGRES_TRIGGER_PROVIDER_ID,
    contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
    packageVersion: POSTGRES_TRIGGER_PACKAGE_VERSION,
    edition: 'oss',
    capabilities: Object.freeze({
      activeClock: true,
      requiredExecutionBaseline: 'async',
      executionTransport: 'routed-queue',
      supportsNativeInspection: false,
      supportsExecutionHistory: true,
    }),

    async reconcile(_change: SchedulerTimingChange): Promise<void> {
      // PostgreSQL scheduled_jobs rows are the direct timing source of truth.
    },

    async getNextRun(_ref: SchedulerScheduleRef): Promise<SchedulerProviderNextRun | null> {
      return null
    },

    async checkHealth(options?: {
      timeoutMs?: number
      signal?: AbortSignal
      callbacks?: Pick<SchedulerActiveClockCallbacks, 'readDeploymentHealth'>
    }): Promise<SchedulerTriggerHealthSnapshot> {
      if (!options?.callbacks?.readDeploymentHealth) {
        return {
          state: 'unknown',
          observedAt: null,
          reasonCode: 'health_reader_unavailable',
        }
      }
      return options.callbacks.readDeploymentHealth({
        deploymentId: settings.deploymentId,
        providerId: POSTGRES_TRIGGER_PROVIDER_ID,
        maxHeartbeatAgeMs: settings.maxHeartbeatAgeMs,
        maxPendingAgeMs: settings.maxPendingAgeMs,
        signal: options.signal,
      })
    },

    async start({ signal, callbacks }): Promise<void> {
      if (loopPromise) return loopPromise

      const controller = new AbortController()
      internalAbort = controller
      const onExternalAbort = () => controller.abort()
      if (signal.aborted) {
        controller.abort()
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true })
      }

      lastHeartbeatAt = 0
      lastPruneAt = 0
      lastReconcileAt = 0

      loopPromise = (async () => {
        logger.info('PostgreSQL scheduler trigger controller started', {
          providerId: POSTGRES_TRIGGER_PROVIDER_ID,
          deploymentId: settings.deploymentId,
          pollIntervalMs: settings.pollIntervalMs,
          batchSize: settings.batchSize,
        })
        try {
          while (!controller.signal.aborted) {
            await runTick(callbacks, controller.signal)
            if (controller.signal.aborted) break
            await waitAbortable(settings.pollIntervalMs, controller.signal)
          }
        } finally {
          signal.removeEventListener('abort', onExternalAbort)
          logger.info('PostgreSQL scheduler trigger controller stopped', {
            providerId: POSTGRES_TRIGGER_PROVIDER_ID,
            deploymentId: settings.deploymentId,
          })
        }
      })()

      return loopPromise
    },

    async stop(): Promise<void> {
      await stopLoop()
    },

    async close(): Promise<void> {
      await stopLoop()
    },
  }
}

export const postgresSchedulerTriggerProvider: SchedulerTriggerProviderDefinition = {
  id: POSTGRES_TRIGGER_PROVIDER_ID,
  contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  packageVersion: POSTGRES_TRIGGER_PACKAGE_VERSION,
  edition: 'oss',
  capabilities: Object.freeze({
    activeClock: true,
    requiredExecutionBaseline: 'async',
    executionTransport: 'routed-queue',
    supportsNativeInspection: false,
    supportsExecutionHistory: true,
  }),
  createProvider(options) {
    return createPostgresSchedulerTriggerProvider(
      options?.settings as PostgresSchedulerTriggerSettings | undefined,
      options?.env,
    )
  },
}

export const schedulerTriggerProvider: SchedulerTriggerProviderDefinition = postgresSchedulerTriggerProvider

export default schedulerTriggerProvider
