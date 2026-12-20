import { createLogger } from '@open-mercato/shared/lib/logger'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  registerTelemetryHttpObserver,
  registerTelemetryJobObserver,
  registerTelemetryMetricObserver,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { ApmCollector } from './lib/collector'
import { isApmCollectionEnabled, loadApmConfig, type ApmConfig } from './lib/config'
import { ApmFlusher } from './lib/flusher'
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

export type StartApmRuntimeOptions = {
  role: ApmInstanceRole
  env?: NodeJS.ProcessEnv
  storage?: ApmStorage
  samplerIntervalMs?: number
  flushTimeoutMs?: number
  jitterMaxMs?: number
  maintenanceIntervalMs?: number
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

  const storage = options.storage ?? createPostgresApmStorage({ config, env })

  // Verify Guard L1/L2 at startup:
  // - Explicit Guard L1 or production Guard L2 violation throws ApmStartupFatalError (fail-fast exit 1).
  // - Transient DB unavailability degrades fail-open into unverified_pending_probe.
  let isolationVerified = false
  try {
    const check = await storage.verifyIsolation({ deferOnUnavailable: false })
    isolationVerified = check !== null
  } catch (error) {
    if (isApmStartupFatalError(error)) {
      await storage.close().catch(() => undefined)
      throw error
    }
    // Transient outage at startup: defer isolation verification to background probe (fail-open)
    logger.warn('APM database unreachable at startup; entering fail-open unverified_pending_probe mode', {
      err: sanitizeApmError(error, 'apm_startup_db_unreachable'),
    })
    safeReportLifecycleError(error, 'apm.startup_db_unreachable')
  }

  if (isolationVerified && config.autoMigrate) {
    try {
      await storage.migrate()
    } catch (error) {
      if (isApmStartupFatalError(error)) {
        await storage.close().catch(() => undefined)
        throw error
      }
      logger.warn('APM auto-migration failed at startup; continuing fail-open', {
        err: sanitizeApmError(error, 'apm_startup_migrate_failed'),
      })
      safeReportLifecycleError(error, 'apm.startup_migrate_failed')
    }
  }

  const collector = new ApmCollector({ config, role: options.role })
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

  const unregisterMetric = registerTelemetryMetricObserver((point) => {
    collector.recordMetric(point)
  })
  const unregisterHttp = registerTelemetryHttpObserver((event) => {
    collector.recordHttp(event)
  })
  const unregisterJob = registerTelemetryJobObserver((event) => {
    collector.recordJob(event)
  })

  let stopped = false
  let unregisterShutdown: (() => void) | null = null

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    const scope = getGlobalScope()
    if (scope[GLOBAL_APM_RUNTIME_KEY] === handle) {
      scope[GLOBAL_APM_RUNTIME_KEY] = null
    }
    try {
      unregisterMetric()
    } catch (error) {
      logger.warn('Failed to unregister APM metric observer', { err: sanitizeApmError(error, 'apm_unregister_metric') })
      safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
    }
    try {
      unregisterHttp()
    } catch (error) {
      logger.warn('Failed to unregister APM HTTP observer', { err: sanitizeApmError(error, 'apm_unregister_http') })
      safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
    }
    try {
      unregisterJob()
    } catch (error) {
      logger.warn('Failed to unregister APM job observer', { err: sanitizeApmError(error, 'apm_unregister_job') })
      safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
    }
    try {
      unregisterShutdown?.()
    } catch (error) {
      logger.warn('Failed to unregister APM shutdown hook', { err: sanitizeApmError(error, 'apm_unregister_shutdown') })
      safeReportLifecycleError(error, 'apm.shutdown_unregister_failed')
    }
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
    } finally {
      try {
        await storage.close()
      } catch (error) {
        logger.warn('Failed to close APM storage pool', { err: sanitizeApmError(error, 'apm_storage_close') })
        safeReportLifecycleError(error, 'apm.shutdown_storage_close_failed')
      }
    }
  }

  const handle: ApmRuntimeHandle = {
    role: options.role,
    config,
    collector,
    sampler,
    flusher,
    storage,
    getIsolationState: () => storage.getIsolationState(),
    hasSharedClusterWarning: () => storage.hasSharedClusterWarning(),
    isBreakerOpen: () => flusher.isBreakerOpen(),
    stop,
  }

  getGlobalScope()[GLOBAL_APM_RUNTIME_KEY] = handle

  unregisterShutdown = registerDeferredShutdownHook(
    'enterprise-apm-flush',
    () => stop(),
    { deadlineMs: 2_500 },
  )

  sampler.start()
  flusher.start()

  return handle
}

export async function stopApmRuntime(): Promise<void> {
  const active = getActiveApmRuntime()
  if (!active) return
  await active.stop()
}
