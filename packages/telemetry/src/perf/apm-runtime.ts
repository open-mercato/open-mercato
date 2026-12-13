/**
 * Phase 0 APM PoC entry point (poc/apm-phase0 branch only, never merged).
 *
 * Loaded only through a dynamic `import()` behind `OM_APM_ENABLED=true`, so
 * the disabled path never evaluates this module. Registers the collector on
 * the shared pool/request/metric seams, swaps the window at each bucket
 * boundary, and flushes closed windows to `OM_APM_DATABASE_URL` through a
 * fail-open circuit breaker. Independent of `TELEMETRY_BACKEND`, which keeps
 * controlling the OTLP export, giving four modes: off, OTel-only, APM-only,
 * OTel+APM.
 */
import { hostname } from 'node:os'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readPoolQueryObserverErrorCount, registerPoolQueryObserver } from '@open-mercato/shared/lib/observability/poolQueryObserver'
import { readRequestObserverErrorCount, registerRequestObserver } from '@open-mercato/shared/lib/observability/requestObserver'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  getTelemetryRuntime,
  readTelemetryMetricObserverErrorCount,
  registerTelemetryMetricObserver,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveApmConfig, resolveTenantHealthFlag, type ApmConfig } from './apm-config'
import { createApmCollector, traceIdFromCarrier, type ApmCollector } from './apm-collector'
import { createApmFlusher, createCircuitBreaker, withTimeout, type ApmFlusher, type ApmSink } from './apm-flusher'
import { createPgApmSink } from './apm-pg-sink'

const REGISTRATION_KEY = Symbol.for('open-mercato.perf.apm.registration')

export type ApmRegistration = {
  config: ApmConfig
  instanceId: string
  collector: ApmCollector
  flusher: ApmFlusher
  rotateAndFlush(partial: boolean): Promise<void>
  dispose(): Promise<void>
}

type GlobalWithApm = typeof globalThis & { [REGISTRATION_KEY]?: ApmRegistration }

const logger = createLogger('apm')

function observerErrors(): number {
  return readPoolQueryObserverErrorCount() + readRequestObserverErrorCount() + readTelemetryMetricObserverErrorCount()
}

function sameDatabaseUrl(left: string | undefined, right: string): boolean {
  if (!left) return false
  try {
    const a = new URL(left)
    const b = new URL(right)
    return a.hostname === b.hostname && (a.port || '5432') === (b.port || '5432') && a.pathname === b.pathname
  } catch {
    return left.trim() === right.trim()
  }
}

export function getApmRegistration(): ApmRegistration | undefined {
  return (globalThis as GlobalWithApm)[REGISTRATION_KEY]
}

export function registerApm(
  host: string,
  overrides: { env?: NodeJS.ProcessEnv; sink?: ApmSink | null } = {},
): ApmRegistration {
  const scope = globalThis as GlobalWithApm
  const existing = scope[REGISTRATION_KEY]
  if (existing) return existing
  const env = overrides.env ?? process.env
  const config = resolveApmConfig(env)
  const instanceId = `${hostname()}:${process.pid}:${host}`
  if (resolveTenantHealthFlag(env.OM_APM_TENANT_HEALTH).invalid) {
    logger.warn('OM_APM_TENANT_HEALTH has an unrecognized value; Tenant Health stays enabled', { value: env.OM_APM_TENANT_HEALTH })
  }

  let sink: ApmSink | null = overrides.sink ?? null
  if (overrides.sink === undefined && config.databaseUrl) {
    if (sameDatabaseUrl(env.DATABASE_URL, config.databaseUrl)) {
      logger.error('OM_APM_DATABASE_URL equals DATABASE_URL; APM writes disabled (guard L1)')
    } else {
      sink = createPgApmSink({
        connectionString: config.databaseUrl,
        instanceId,
        ioTimeoutMs: config.ioTimeoutMs,
        poolMax: config.poolMax,
        onPoolError: (error) => logger.warn('APM pool error', { err: error.message }),
      })
    }
  } else if (!config.databaseUrl && overrides.sink === undefined) {
    logger.warn('OM_APM_ENABLED without OM_APM_DATABASE_URL; windows are aggregated and dropped')
  }

  const collector = createApmCollector(config, {
    traceIdProvider: () => {
      const runtime = getTelemetryRuntime()
      if (!runtime) return null
      try {
        return traceIdFromCarrier(runtime.captureTraceContext())
      } catch {
        return null
      }
    },
  })
  const breaker = createCircuitBreaker({
    failureThreshold: config.breakerFailures,
    openMs: config.breakerOpenMs,
    maxOpenMs: config.breakerMaxOpenMs,
  })
  const flusher = createApmFlusher({
    sink,
    breaker,
    maxPendingBytes: config.maxBufferBytes,
    ioTimeoutMs: config.ioTimeoutMs,
    onStateChange: ({ state, error }) => {
      if (state === 'open') logger.warn('APM circuit breaker open; dropping APM buffers (fail-open)', { error })
      else logger.info('APM circuit breaker closed; APM writes resumed')
    },
  })

  const rotateAndFlush = async (partial: boolean) => {
    const counters = flusher.counters()
    const batch = collector.rotate(Date.now(), partial, {
      droppedRows: counters.droppedRows,
      droppedSamples: counters.droppedSamples,
      flushFailures: counters.flushFailures,
      breakerOpenMs: counters.breakerOpenMs,
      pendingBytes: counters.pendingBytes,
    }, observerErrors())
    flusher.enqueue(batch)
    await flusher.flush()
  }

  let swapTimer: NodeJS.Timeout | null = null
  const scheduleSwap = () => {
    const nowMs = Date.now()
    const nextBoundary = (Math.floor(nowMs / config.bucketMs) + 1) * config.bucketMs
    swapTimer = setTimeout(() => {
      scheduleSwap()
      rotateAndFlush(false).catch((error: unknown) => logger.warn('APM flush tick failed', { err: String(error) }))
    }, nextBoundary - nowMs)
    swapTimer.unref?.()
  }
  scheduleSwap()

  const statsTimer = setInterval(() => {
    logger.info('APM stats', { host, pid: process.pid, ...collector.stats(), ...flusher.counters(), observerErrors: observerErrors() })
  }, config.statsLogMs)
  statsTimer.unref?.()

  const disposePool = registerPoolQueryObserver(collector.poolObserver)
  const disposeRequest = registerRequestObserver(collector.requestObserver)
  const disposeMetric = registerTelemetryMetricObserver(collector.metricObserver)

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (swapTimer) clearTimeout(swapTimer)
    clearInterval(statsTimer)
    disposePool()
    disposeRequest()
    disposeMetric()
    disposeShutdownHook()
    try {
      await withTimeout(rotateAndFlush(true), config.ioTimeoutMs)
    } catch (error) {
      logger.warn('APM final flush failed', { err: String(error) })
    }
    await sink?.close().catch(() => undefined)
    delete scope[REGISTRATION_KEY]
  }
  const disposeShutdownHook = registerDeferredShutdownHook('apm.flush', () => dispose())

  const registration: ApmRegistration = { config, instanceId, collector, flusher, rotateAndFlush, dispose }
  scope[REGISTRATION_KEY] = registration
  logger.info('APM enabled', {
    host,
    instanceId,
    sink: sink ? 'postgres' : 'none',
    bucketMs: config.bucketMs,
    maxBufferBytes: config.maxBufferBytes,
    tenantHealth: config.tenantHealth,
    maxTenants: config.maxTenants,
  })
  return registration
}
