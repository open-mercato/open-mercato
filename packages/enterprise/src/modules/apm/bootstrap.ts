import { createLogger } from '@open-mercato/shared/lib/logger'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  registerTelemetryHttpObserver,
  registerTelemetryJobObserver,
  registerTelemetryMetricObserver,
  registerTelemetryRateLimitObserver,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { ApmCollector } from './lib/collector'
import { isApmCollectionEnabled, loadApmConfig, type ApmConfig } from './lib/config'
import { ApmFlusher } from './lib/flusher'
import {
  buildResolvedRateLimitHashKey,
  resolveRateLimitHashKey,
  type ResolvedRateLimitHashKey,
} from './lib/rateLimitHashKey'
import { sanitizeApmError } from './lib/redact'
import { ApmRuntimeSampler } from './lib/sampler'
import { createPostgresApmStorage } from './lib/storage/postgres'
import {
  isApmStartupFatalError,
  type ApmInstanceRole,
  type ApmIsolationState,
  type ApmStorage,
} from './lib/storage/types'

const logger = createLogger('apm').child({ component: 'bootstrap' })

const GLOBAL_APM_RUNTIME_KEY = Symbol.for('@open-mercato/enterprise.apmRuntime')
const DEFAULT_RETRY_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const

export type ApmRuntimeHandle = {
  readonly role: ApmInstanceRole
  readonly config: ApmConfig
  readonly collector: ApmCollector
  readonly sampler: ApmRuntimeSampler
  readonly flusher: ApmFlusher
  readonly storage: ApmStorage
  getIsolationState(): ApmIsolationState
  hasSharedClusterWarning(): boolean
  isBreakerOpen(): boolean
  isCollectionActive(): boolean
  runDeferredStartupRetry(): Promise<boolean>
  stop(): Promise<void>
}

type GlobalScope = typeof globalThis & {
  [GLOBAL_APM_RUNTIME_KEY]?: ApmRuntimeHandle | null
}

function getGlobalScope(): GlobalScope {
  return globalThis as GlobalScope
}

export function getActiveApmRuntime(): ApmRuntimeHandle | null {
  return getGlobalScope()[GLOBAL_APM_RUNTIME_KEY] ?? null
}

function safeReportLifecycleError(error: unknown, code: string): void {
  try {
    reportTelemetryError(sanitizeApmError(error, code), {
      module: 'apm',
      code,
    })
  } catch (reporterErr) {
    logger.warn('APM telemetry error reporter threw; degraded safely', {
      code,
      err: sanitizeApmError(reporterErr, 'reporter_threw'),
    })
  }
}

async function raceWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const boundedMs = Math.max(1, Math.floor(timeoutMs))
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${boundedMs}ms`))
    }, boundedMs)
    timer.unref?.()
  })
  // Prevent unhandled rejection if the inner promise rejects after timeout wins the race.
  promise.catch(() => undefined)
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type StartApmRuntimeOptions = {
  role: ApmInstanceRole
  env?: NodeJS.ProcessEnv
  storage?: ApmStorage
  startupTimeoutMs?: number
  retryBackoffScheduleMs?: readonly number[]
  random?: () => number
  samplerIntervalMs?: number
  flushTimeoutMs?: number
  jitterMaxMs?: number
  maintenanceIntervalMs?: number
  resolveRlHashKey?: (options: {
    config: ApmConfig
    env: NodeJS.ProcessEnv
    signal: AbortSignal
  }) => Promise<ResolvedRateLimitHashKey | null>
}

export async function startApmRuntime(options: StartApmRuntimeOptions): Promise<ApmRuntimeHandle | null> {
  const env = options.env ?? process.env

  // Defensive fail-closed runtime guard: even if the module was baked into a build,
  // launching with Enterprise or APM runtime flags disabled must stay a complete no-op.
  if (!isApmCollectionEnabled(env)) {
    return null
  }

  const existing = getActiveApmRuntime()
  if (existing) {
    return existing
  }

  const config = loadApmConfig(env)
  if (!config.databaseUrl && !options.storage) {
    logger.info('Enterprise APM enabled without OM_APM_DATABASE_URL; skipping background collection (fail-open)')
    return null
  }

  const startupTimeoutMs = Math.max(50, Math.floor(options.startupTimeoutMs ?? config.startupTimeoutMs))
  const retrySchedule = options.retryBackoffScheduleMs ?? DEFAULT_RETRY_BACKOFF_MS
  const random = options.random ?? Math.random
  const deadlineAt = Date.now() + startupTimeoutMs
  const getRemainingMs = () => Math.max(0, deadlineAt - Date.now())

  const storage = options.storage ?? createPostgresApmStorage({
    config,
    env,
    requireMigration: config.autoMigrate,
  })

  // Phase 1 of startup (bounded by OM_APM_STARTUP_TIMEOUT_MS):
  // - Completed Guard L1 or production Guard L2 violation throws ApmStartupFatalError (fail-fast exit 1).
  // - Transient DB unavailability or deadline expiry degrades fail-open into deferred collection.
  let isolationVerified = false
  let migrationReady = !config.autoMigrate
  let permanentlyDisabled = false

  try {
    const remaining = getRemainingMs()
    if (remaining <= 0) {
      throw new Error(`[internal] APM startup isolation check timed out after ${startupTimeoutMs}ms`)
    }
    const check = await raceWithDeadline(
      storage.verifyIsolation({ deferOnUnavailable: false, timeoutMs: remaining }),
      remaining,
      'APM startup isolation check',
    )
    isolationVerified = check !== null
  } catch (error) {
    if (isApmStartupFatalError(error)) {
      await storage.close().catch(() => undefined)
      throw error
    }
    logger.warn('APM database unreachable or exceeded startup deadline; deferring collection fail-open', {
      startupTimeoutMs,
      err: sanitizeApmError(error, 'apm_startup_db_unreachable'),
    })
    safeReportLifecycleError(error, 'apm.startup_db_unreachable')
  }

  // Phase 2 of startup (within the SAME startup deadline):
  // Use non-blocking pg_try_advisory_lock so startup readiness is never stalled by another replica.
  if (isolationVerified && config.autoMigrate) {
    const remaining = getRemainingMs()
    if (remaining <= 0) {
      logger.warn('APM startup deadline reached before auto-migration; deferring collection fail-open', {
        startupTimeoutMs,
      })
    } else {
      try {
        const migRes = await raceWithDeadline(
          storage.migrate({ mode: 'try', timeoutMs: remaining }),
          remaining,
          'APM startup auto-migration',
        )
        if (migRes.lockAcquired) {
          migrationReady = true
        } else {
          logger.warn('APM startup migration lock held by another instance; deferring collection fail-open', {
            startupTimeoutMs,
          })
        }
      } catch (error) {
        if (isApmStartupFatalError(error)) {
          await storage.close().catch(() => undefined)
          throw error
        }
        logger.warn('APM auto-migration failed or exceeded startup deadline; deferring collection fail-open', {
          startupTimeoutMs,
          err: sanitizeApmError(error, 'apm_startup_migrate_failed'),
        })
        safeReportLifecycleError(error, 'apm.startup_migrate_failed')
      }
    }
  }

  const envRlHashKey = config.rlHashKey?.trim() ?? ''
  const initialRlHashKey: ResolvedRateLimitHashKey | null =
    config.rlEnabled && !options.resolveRlHashKey && envRlHashKey.length >= 16
      ? buildResolvedRateLimitHashKey(envRlHashKey, 'env')
      : null
  const collector = new ApmCollector({ config, role: options.role, initialRlHashKey })
  const sampler = new ApmRuntimeSampler({
    collector,
    intervalMs: options.samplerIntervalMs,
  })
  const flusher = new ApmFlusher({
    collector,
    storage,
    autoMigrate: config.autoMigrate,
    flushTimeoutMs: options.flushTimeoutMs,
    jitterMaxMs: options.jitterMaxMs,
    maintenanceIntervalMs: options.maintenanceIntervalMs,
  })

  let stopped = false
  let collectionActivated = false
  let unregisterMetric: (() => void) | null = null
  let unregisterHttp: (() => void) | null = null
  let unregisterJob: (() => void) | null = null
  let unregisterRateLimit: (() => void) | null = null
  let unregisterShutdown: (() => void) | null = null
  let deferredRetryTimer: ReturnType<typeof setTimeout> | null = null
  let retryStep = 0
  let retryInFlight = false
  let rlKeyRetryTimer: ReturnType<typeof setTimeout> | null = null
  let rlKeyRetryStep = 0
  let rlKeyResolveInFlight = false
  const rlKeyAbortController = new AbortController()

  const clearDeferredRetryTimer = () => {
    if (deferredRetryTimer) {
      clearTimeout(deferredRetryTimer)
      deferredRetryTimer = null
    }
  }

  const clearRlKeyRetryTimer = () => {
    if (rlKeyRetryTimer) {
      clearTimeout(rlKeyRetryTimer)
      rlKeyRetryTimer = null
    }
  }

  const resolveRlHashKeyFn = options.resolveRlHashKey ?? (
    ({ config: cfg, env: e, signal }) => resolveRateLimitHashKey({ config: cfg, env: e, signal })
  )

  const scheduleRlKeyRetry = () => {
    if (stopped || permanentlyDisabled || !config.rlEnabled || collector.hasRateLimitHashKey()) return
    // Do not retry if an explicit env key was configured (invalid/short env key won't change via DB retry)
    if (config.rlHashKey) return
    clearRlKeyRetryTimer()
    const baseDelay = retrySchedule[Math.min(rlKeyRetryStep, retrySchedule.length - 1)] ?? 300_000
    const jitterFactor = 0.85 + random() * 0.3
    const delayMs = Math.max(10, Math.round(baseDelay * jitterFactor))
    rlKeyRetryTimer = setTimeout(() => {
      rlKeyRetryTimer = null
      void attemptRlHashKeyResolution()
    }, delayMs)
    rlKeyRetryTimer.unref?.()
  }

  const attemptRlHashKeyResolution = async (): Promise<void> => {
    if (stopped || permanentlyDisabled || !isolationVerified || !config.rlEnabled) return
    if (collector.hasRateLimitHashKey() || rlKeyResolveInFlight) return
    rlKeyResolveInFlight = true
    try {
      const resolved = await resolveRlHashKeyFn({
        config,
        env,
        signal: rlKeyAbortController.signal,
      })
      if (stopped || permanentlyDisabled) return
      if (resolved) {
        collector.setRateLimitHashKey(resolved)
        clearRlKeyRetryTimer()
        return
      }
      scheduleRlKeyRetry()
      rlKeyRetryStep = Math.min(rlKeyRetryStep + 1, retrySchedule.length - 1)
    } catch (error) {
      if (!stopped && !permanentlyDisabled) {
        logger.warn('APM rate-limit hash key resolution threw; will retry with backoff', {
          err: sanitizeApmError(error, 'apm_rl_hash_key_threw'),
        })
        safeReportLifecycleError(error, 'apm.rl_hash_key_threw')
        scheduleRlKeyRetry()
        rlKeyRetryStep = Math.min(rlKeyRetryStep + 1, retrySchedule.length - 1)
      }
    } finally {
      rlKeyResolveInFlight = false
    }
  }

  const activateCollection = () => {
    if (stopped || collectionActivated || permanentlyDisabled) return
    collectionActivated = true
    clearDeferredRetryTimer()
    unregisterMetric = registerTelemetryMetricObserver((point) => {
      collector.recordMetric(point)
    })
    unregisterHttp = registerTelemetryHttpObserver((event) => {
      collector.recordHttp(event)
    })
    unregisterJob = registerTelemetryJobObserver((event) => {
      collector.recordJob(event)
    })
    if (config.rlEnabled) {
      unregisterRateLimit = registerTelemetryRateLimitObserver((event) => {
        collector.recordRateLimit(event)
      })
      // Strictly gated after isolationVerified && config.rlEnabled; non-blocking so startup deadline is never extended.
      void attemptRlHashKeyResolution()
    }
    sampler.start()
    flusher.start()
  }

  const scheduleDeferredRetry = () => {
    if (stopped || collectionActivated || permanentlyDisabled) return
    clearDeferredRetryTimer()
    const baseDelay = retrySchedule[Math.min(retryStep, retrySchedule.length - 1)] ?? 300_000
    const jitterFactor = 0.85 + random() * 0.3
    const delayMs = Math.max(10, Math.round(baseDelay * jitterFactor))
    deferredRetryTimer = setTimeout(() => {
      deferredRetryTimer = null
      void runDeferredStartupRetry()
    }, delayMs)
    deferredRetryTimer.unref?.()
  }

  const runDeferredStartupRetry = async (): Promise<boolean> => {
    if (stopped || permanentlyDisabled) return false
    if (collectionActivated) return true
    if (retryInFlight) return false
    retryInFlight = true
    try {
      if (!isolationVerified) {
        try {
          const check = await raceWithDeadline(
            storage.verifyIsolation({ deferOnUnavailable: true, timeoutMs: startupTimeoutMs }),
            startupTimeoutMs,
            'APM deferred isolation check',
          )
          if (storage.getIsolationState() === 'permanently_disabled_isolation_violation') {
            permanentlyDisabled = true
            clearDeferredRetryTimer()
            return false
          }
          if (!check) {
            retryStep = Math.min(retryStep + 1, retrySchedule.length - 1)
            scheduleDeferredRetry()
            return false
          }
          isolationVerified = true
        } catch (error) {
          if (isApmStartupFatalError(error)) {
            permanentlyDisabled = true
            clearDeferredRetryTimer()
            logger.error('APM deferred isolation check detected violation; permanently disabling APM', {
              code: error.code,
              err: sanitizeApmError(error, error.code),
            })
            safeReportLifecycleError(error, `apm.isolation_${error.code}`)
            return false
          }
          logger.warn('APM deferred isolation retry failed; will retry with backoff', {
            err: sanitizeApmError(error, 'apm_deferred_verify_failed'),
          })
          retryStep = Math.min(retryStep + 1, retrySchedule.length - 1)
          scheduleDeferredRetry()
          return false
        }
      }

      if (config.autoMigrate && !migrationReady) {
        const migrateTimeoutMs = Math.max(startupTimeoutMs * 2, 1_000)
        try {
          const migRes = await raceWithDeadline(
            storage.migrate({ mode: 'try', timeoutMs: migrateTimeoutMs }),
            migrateTimeoutMs,
            'APM deferred auto-migration',
          )
          if (!migRes.lockAcquired) {
            retryStep = Math.min(retryStep + 1, retrySchedule.length - 1)
            scheduleDeferredRetry()
            return false
          }
          migrationReady = true
        } catch (error) {
          if (isApmStartupFatalError(error)) {
            permanentlyDisabled = true
            clearDeferredRetryTimer()
            logger.error('APM deferred migration detected isolation violation; permanently disabling APM', {
              code: error.code,
              err: sanitizeApmError(error, error.code),
            })
            safeReportLifecycleError(error, `apm.isolation_${error.code}`)
            return false
          }
          logger.warn('APM deferred auto-migration failed; will retry with backoff', {
            err: sanitizeApmError(error, 'apm_deferred_migrate_failed'),
          })
          retryStep = Math.min(retryStep + 1, retrySchedule.length - 1)
          scheduleDeferredRetry()
          return false
        }
      }

      if (isolationVerified && migrationReady) {
        activateCollection()
        return true
      }
      return false
    } finally {
      retryInFlight = false
    }
  }

  const getIsolationState = (): ApmIsolationState => {
    const storageState = storage.getIsolationState()
    if (permanentlyDisabled || storageState === 'permanently_disabled_isolation_violation') {
      return 'permanently_disabled_isolation_violation'
    }
    if (storageState === 'unconfigured') {
      return 'unconfigured'
    }
    if (!isolationVerified) {
      return 'unverified_pending_probe'
    }
    if (config.autoMigrate && !migrationReady) {
      return 'migration_pending'
    }
    return 'ready'
  }

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    clearDeferredRetryTimer()
    clearRlKeyRetryTimer()
    rlKeyAbortController.abort()
    const scope = getGlobalScope()
    if (scope[GLOBAL_APM_RUNTIME_KEY] === handle) {
      scope[GLOBAL_APM_RUNTIME_KEY] = null
    }
    if (unregisterMetric) {
      try {
        unregisterMetric()
      } catch (error) {
        logger.warn('Failed to unregister APM metric observer', { err: sanitizeApmError(error, 'apm_unregister_metric') })
        safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
      }
    }
    if (unregisterHttp) {
      try {
        unregisterHttp()
      } catch (error) {
        logger.warn('Failed to unregister APM HTTP observer', { err: sanitizeApmError(error, 'apm_unregister_http') })
        safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
      }
    }
    if (unregisterJob) {
      try {
        unregisterJob()
      } catch (error) {
        logger.warn('Failed to unregister APM job observer', { err: sanitizeApmError(error, 'apm_unregister_job') })
        safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
      }
    }
    if (unregisterRateLimit) {
      try {
        unregisterRateLimit()
      } catch (error) {
        logger.warn('Failed to unregister APM rate-limit observer', { err: sanitizeApmError(error, 'apm_unregister_rate_limit') })
        safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
      }
    }
    try {
      unregisterShutdown?.()
    } catch (error) {
      logger.warn('Failed to unregister APM shutdown hook', { err: sanitizeApmError(error, 'apm_unregister_shutdown') })
      safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
    }
    if (collectionActivated) {
      try {
        sampler.stop()
      } catch (error) {
        logger.warn('Failed to stop APM sampler', { err: sanitizeApmError(error, 'apm_sampler_stop') })
        safeReportLifecycleError(error, 'apm.shutdown_sampler_failed')
      }
      try {
        await flusher.shutdown()
      } catch (error) {
        logger.warn('Failed to flush APM on shutdown', { err: sanitizeApmError(error, 'apm_flusher_shutdown') })
        safeReportLifecycleError(error, 'apm.shutdown_flush_failed')
      }
    }
    try {
      await storage.close()
    } catch (error) {
      logger.warn('Failed to close APM storage pool', { err: sanitizeApmError(error, 'apm_storage_close') })
      safeReportLifecycleError(error, 'apm.shutdown_storage_close_failed')
    }
  }

  const handle: ApmRuntimeHandle = {
    role: options.role,
    config,
    collector,
    sampler,
    flusher,
    storage,
    getIsolationState,
    hasSharedClusterWarning: () => storage.hasSharedClusterWarning(),
    isBreakerOpen: () => flusher.isBreakerOpen(),
    isCollectionActive: () => collectionActivated,
    runDeferredStartupRetry,
    stop,
  }

  getGlobalScope()[GLOBAL_APM_RUNTIME_KEY] = handle

  unregisterShutdown = registerDeferredShutdownHook(
    'enterprise-apm-flush',
    () => stop(),
    { deadlineMs: 2_500 },
  )

  if (isolationVerified && migrationReady) {
    activateCollection()
  } else {
    scheduleDeferredRetry()
  }

  return handle
}

export async function stopApmRuntime(): Promise<void> {
  const active = getActiveApmRuntime()
  if (!active) return
  await active.stop()
}
