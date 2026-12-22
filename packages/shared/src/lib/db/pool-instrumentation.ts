import { performance } from 'node:perf_hooks'
import { createLogger } from '../logger'
import {
  getTelemetryRuntime,
  isTelemetryBackendEnabled,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
} from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'db-pool-instrumentation' })

export type PoolEventSource = {
  on(event: 'error', listener: (err: unknown) => void): unknown
  on(event: 'connect', listener: (client: { on(event: 'error', listener: (err: unknown) => void): unknown }) => void): unknown
  options?: Record<string, unknown>
}

export type PoolRelease = (release?: unknown) => void

export type PoolConnectCallback = (
  err: Error | undefined,
  client: unknown,
  done: PoolRelease,
) => void

export type PoolConnect = {
  (): Promise<unknown>
  (callback: PoolConnectCallback): void
}

type PromisePoolConnect = () => Promise<unknown>
type CallbackPoolConnect = (callback: PoolConnectCallback) => void

export type ObservablePool = PoolEventSource & {
  totalCount: number
  idleCount: number
  waitingCount: number
  connect: PoolConnect
  ended?: boolean
}

export type DatabasePoolLike = {
  totalCount?: number
  idleCount?: number
  waitingCount?: number
  options?: { max?: unknown }
  ended?: boolean
  connect?: (...args: never[]) => unknown
}

// Keep the existing globalThis symbol so duplicated server chunks and existing
// test cleanups share the same process-wide pool instrumentation store.
const GLOBAL_POOL_INSTRUMENTATION_KEY = Symbol.for(
  '@open-mercato/shared.primaryPoolInstrumentation',
)

type PoolInstrumentationEntry = {
  name: string
  dispose(): void
}

type PoolInstrumentationStore = {
  entries: Map<DatabasePoolLike, PoolInstrumentationEntry>
  collector?: () => void
  disposeCollector?: () => void
}

type AggregatedPoolCounts = {
  idle: number
  used: number
  pending: number
  maximumTotal: number
  hasMaximum: boolean
}

function poolInstrumentationStore(): PoolInstrumentationStore {
  const globalStore = globalThis as unknown as Record<
    symbol,
    (Partial<PoolInstrumentationStore> & { active?: PoolInstrumentationEntry }) | undefined
  >
  const existing = globalStore[GLOBAL_POOL_INSTRUMENTATION_KEY]
  if (existing) {
    if (!(existing.entries instanceof Map)) {
      existing.entries = new Map()
    }
    return existing as PoolInstrumentationStore
  }
  const created: PoolInstrumentationStore = { entries: new Map() }
  globalStore[GLOBAL_POOL_INSTRUMENTATION_KEY] = created
  return created
}

function readPoolCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}

function readPoolMaximum(pool: DatabasePoolLike): number | undefined {
  const maximum = pool.options?.max
  return typeof maximum === 'number' && Number.isFinite(maximum)
    ? maximum
    : undefined
}

function isConnectInstrumentationEnabled(): boolean {
  return Boolean(getTelemetryRuntime()) || isTelemetryBackendEnabled()
}

/**
 * Sampled database-pool view under the app-owned `om.db.pool.*` namespace. The
 * semantic-convention `db.client.connection.*` names are left to
 * `@opentelemetry/instrumentation-pg`, which emits them as UpDownCounters in
 * OTLP mode; reusing them here would export two conflicting streams per name.
 *
 * Aggregates across all currently active (non-ended) instrumented pools sharing
 * the same `pool` label in the process so duplicated Next.js App Router
 * production chunks cannot silence another chunk's active pool.
 */
function recordPoolsState(instrumentationStore: PoolInstrumentationStore): void {
  const byName = new Map<string, AggregatedPoolCounts>()

  for (const [pool, instrumentation] of Array.from(instrumentationStore.entries.entries())) {
    if (pool.ended) {
      instrumentation.dispose()
      continue
    }
    const poolName = instrumentation.name || 'primary'
    let counts = byName.get(poolName)
    if (!counts) {
      counts = { idle: 0, used: 0, pending: 0, maximumTotal: 0, hasMaximum: false }
      byName.set(poolName, counts)
    }

    const poolIdle = readPoolCount(pool.idleCount)
    const poolTotal = readPoolCount(pool.totalCount)
    const poolUsed = Math.max(0, poolTotal - poolIdle)
    counts.idle += poolIdle
    counts.used += poolUsed
    counts.pending += readPoolCount(pool.waitingCount)

    const maximum = readPoolMaximum(pool)
    if (maximum !== undefined) {
      counts.hasMaximum = true
      counts.maximumTotal += maximum
    }
  }

  for (const [poolName, counts] of byName.entries()) {
    recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.pool.connections',
      value: counts.idle,
      labels: { pool: poolName, state: 'idle' },
      unit: '{connection}',
    })
    recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.pool.connections',
      value: counts.used,
      labels: { pool: poolName, state: 'used' },
      unit: '{connection}',
    })
    recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.pool.pending_requests',
      value: counts.pending,
      labels: { pool: poolName },
      unit: '{request}',
    })

    if (counts.hasMaximum) {
      recordTelemetryMetric({
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: counts.maximumTotal,
        labels: { pool: poolName },
        unit: '{connection}',
      })
    }
  }
}

function ensurePoolCollector(instrumentationStore: PoolInstrumentationStore): void {
  if (!instrumentationStore.collector) {
    instrumentationStore.collector = () => recordPoolsState(instrumentationStore)
  }
  instrumentationStore.disposeCollector = registerTelemetryMetricCollector(
    instrumentationStore.collector,
  )
}

/**
 * Attach `om.db.pool.*` saturation metrics (`connections{idle,used}`,
 * `pending_requests`, `max`, `wait_time`) to a long-lived `pg.Pool` under a
 * fixed low-cardinality `pool` label.
 *
 * Install before `configureDatabasePool` / `configureDatabaseTransport` so the
 * acquisition wait timer sits directly around `pg.Pool.connect` (inside any RLS
 * wrapper) and never includes session setup queries. When telemetry is off, no
 * `connect` wrapper is installed and connection acquisition pays zero overhead.
 */
export function instrumentDatabasePool(
  pool: DatabasePoolLike,
  name: string,
  now: () => number = () => performance.now(),
): () => void {
  const poolName = name.trim()
  if (!poolName) {
    throw new Error('[internal] Database pool instrumentation requires a non-empty pool name')
  }

  const instrumentationStore = poolInstrumentationStore()
  instrumentationStore.entries.get(pool)?.dispose()
  if (pool.ended) {
    return () => {}
  }

  const originalConnect = typeof pool.connect === 'function'
    ? (pool.connect as PoolConnect)
    : undefined
  let instrumentedConnect: PoolConnect | undefined

  if (originalConnect && isConnectInstrumentationEnabled()) {
    let metricFailureLogged = false

    const recordWait = (startedAt: number) => {
      try {
        recordTelemetryMetric({
          kind: 'histogram',
          name: 'om.db.pool.wait_time',
          value: Math.max(0, now() - startedAt) / 1_000,
          labels: { pool: poolName },
          unit: 's',
        })
      } catch (err) {
        try {
          getTelemetryRuntime()?.reportError(err, {
            module: 'telemetry',
            code: 'telemetry.pool_wait_metric_failed',
          })
        } catch {}
        if (metricFailureLogged) return
        metricFailureLogged = true
        logger.warn('Failed to record pg pool acquisition wait metric', { pool: poolName, err })
      }
    }

    instrumentedConnect = function (
      this: DatabasePoolLike,
      callback?: PoolConnectCallback,
    ): Promise<unknown> | void {
      if (!getTelemetryRuntime()) {
        if (typeof callback === 'function') {
          return (originalConnect as CallbackPoolConnect).call(this, callback)
        }
        return (originalConnect as PromisePoolConnect).call(this)
      }

      const startedAt = now()
      if (typeof callback === 'function') {
        return (originalConnect as CallbackPoolConnect).call(this, (err, client, done) => {
          recordWait(startedAt)
          callback(err, client, done)
        })
      }

      try {
        const result = (originalConnect as PromisePoolConnect).call(this)
        if (!result || typeof (result as { then?: unknown }).then !== 'function') {
          recordWait(startedAt)
          return result
        }
        return result.then(
          (client: unknown) => {
            recordWait(startedAt)
            return client
          },
          (err: unknown) => {
            recordWait(startedAt)
            throw err
          },
        )
      } catch (err) {
        recordWait(startedAt)
        throw err
      }
    } as PoolConnect

    pool.connect = instrumentedConnect
  }

  let disposed = false
  const instrumentation: PoolInstrumentationEntry = { name: poolName, dispose: () => {} }
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (instrumentedConnect && pool.connect === instrumentedConnect) {
      pool.connect = originalConnect
    }
    if (instrumentationStore.entries.get(pool) === instrumentation) {
      instrumentationStore.entries.delete(pool)
    }
    if (instrumentationStore.entries.size === 0) {
      instrumentationStore.disposeCollector?.()
      instrumentationStore.disposeCollector = undefined
    }
  }
  instrumentation.dispose = dispose
  instrumentationStore.entries.set(pool, instrumentation)
  ensurePoolCollector(instrumentationStore)
  return dispose
}

/**
 * Remove instrumentation for a previously instrumented pool when the caller
 * closes the pool without holding the original disposer handle.
 */
export function disposeDatabasePoolInstrumentation(pool: DatabasePoolLike): void {
  poolInstrumentationStore().entries.get(pool)?.dispose()
}

export function instrumentPrimaryPool(
  pool: ObservablePool,
  now: () => number = () => performance.now(),
): () => void {
  return instrumentDatabasePool(pool, 'primary', now)
}
