/**
 * Variant D hot-path stub (perf/apm-variants branch only, never merged).
 *
 * Models the per-request cost of an in-process APM collection path without
 * OpenTelemetry: every runtime-pool query is timed and fingerprinted (100%, no
 * sampling, no fingerprint cache) into a bounded in-memory aggregate, and every
 * API request folds its query intervals into a per-route aggregate (wall time,
 * cumulative DB time, union DB time, query count). Nothing leaves the process;
 * a once-per-minute log line reports volume and approximate memory.
 *
 * Loaded only through a dynamic `import()` behind `PERF_APM_STUB=on`, so the
 * disabled path never evaluates this module.
 */
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getRequestScopeSlot, peekRequestScopeSlot } from '@open-mercato/shared/lib/di/request-scope'
import {
  readPoolQueryObserverErrorCount,
  registerPoolQueryObserver,
  type PoolQueryObserver,
} from '@open-mercato/shared/lib/observability/poolQueryObserver'
import {
  readRequestObserverErrorCount,
  registerRequestObserver,
  type ObservedRequest,
  type RequestObserver,
} from '@open-mercato/shared/lib/observability/requestObserver'
import { PG_STATEMENT_MAX_SCAN_BYTES, REDACTED_SQL_STATEMENT, sanitizeSqlStatement } from '../provider/sanitize-sql'

export const APM_STUB_HISTOGRAM_BOUNDS_MS: readonly number[] = [
  1, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 10000,
]
export const APM_STUB_MAX_KEYS = 5000
export const APM_STUB_OVERFLOW_KEY = '__other__'
export const APM_STUB_LOG_INTERVAL_MS = 60_000

const REQUEST_TIMELINE_SLOT = Symbol.for('open-mercato.perf.apmStub.requestTimeline')
const STUB_REGISTRATION_KEY = Symbol.for('open-mercato.perf.apmStub.registration')
const DISTRIBUTION_BYTES = 256
const MAP_ENTRY_BYTES = 48
const ROUTE_ENTRY_BYTES = 64

export type Distribution = {
  count: number
  sum: number
  buckets: Uint32Array
}

export function createDistribution(): Distribution {
  return { count: 0, sum: 0, buckets: new Uint32Array(APM_STUB_HISTOGRAM_BOUNDS_MS.length + 1) }
}

export function histogramBucketIndex(value: number): number {
  for (let index = 0; index < APM_STUB_HISTOGRAM_BOUNDS_MS.length; index += 1) {
    if (value <= APM_STUB_HISTOGRAM_BOUNDS_MS[index]) return index
  }
  return APM_STUB_HISTOGRAM_BOUNDS_MS.length
}

export function recordDistribution(distribution: Distribution, value: number): void {
  distribution.count += 1
  distribution.sum += value
  distribution.buckets[histogramBucketIndex(value)] += 1
}

export type KeyedAggregate<T> = {
  readonly entries: Map<string, T>
  readonly maxKeys: number
  keyCount: number
  overflowCount: number
  keyBytes: number
  resolve(key: string): T
}

export function createKeyedAggregate<T>(maxKeys: number, create: () => T): KeyedAggregate<T> {
  const entries = new Map<string, T>()
  const aggregate: KeyedAggregate<T> = {
    entries,
    maxKeys,
    keyCount: 0,
    overflowCount: 0,
    keyBytes: 0,
    resolve(key) {
      const existing = entries.get(key)
      if (existing !== undefined) return existing
      if (aggregate.keyCount < maxKeys) {
        const created = create()
        entries.set(key, created)
        aggregate.keyCount += 1
        aggregate.keyBytes += key.length * 2
        return created
      }
      aggregate.overflowCount += 1
      let overflow = entries.get(APM_STUB_OVERFLOW_KEY)
      if (overflow === undefined) {
        overflow = create()
        entries.set(APM_STUB_OVERFLOW_KEY, overflow)
      }
      return overflow
    },
  }
  return aggregate
}

export type IntervalSummary = {
  count: number
  sumMs: number
  unionMs: number
}

/**
 * `bounds` is a flat `[start0, end0, start1, end1, …]` list; an end of `NaN`
 * marks a query still in flight when the request ended. Intervals are clamped
 * to the request window, intervals that start at or after the window end are
 * dropped (late, non-awaited work that inherited the scope), and the union is
 * computed by sorting on start and merging overlapping or touching intervals.
 */
export function summarizeIntervals(bounds: readonly number[], windowStart: number, windowEnd: number): IntervalSummary {
  const clamped: Array<[number, number]> = []
  let sumMs = 0
  for (let index = 0; index + 1 < bounds.length; index += 2) {
    const rawStart = bounds[index]
    if (!(rawStart < windowEnd)) continue
    const rawEnd = bounds[index + 1]
    const start = Math.max(rawStart, windowStart)
    const end = Math.min(Number.isNaN(rawEnd) ? windowEnd : rawEnd, windowEnd)
    if (end < start) continue
    clamped.push([start, end])
    sumMs += end - start
  }
  if (clamped.length === 0) return { count: 0, sumMs: 0, unionMs: 0 }
  clamped.sort((left, right) => left[0] - right[0])
  let unionMs = 0
  let [mergedStart, mergedEnd] = clamped[0]
  for (let index = 1; index < clamped.length; index += 1) {
    const [start, end] = clamped[index]
    if (start <= mergedEnd) {
      if (end > mergedEnd) mergedEnd = end
      continue
    }
    unionMs += mergedEnd - mergedStart
    mergedStart = start
    mergedEnd = end
  }
  unionMs += mergedEnd - mergedStart
  return { count: clamped.length, sumMs, unionMs }
}

type RequestTimeline = {
  startedAt: number
  closed: boolean
  bounds: number[]
}

type QueryToken = {
  timeline: RequestTimeline
  index: number
}

export type RouteAggregate = {
  wallMs: Distribution
  dbSumMs: Distribution
  dbUnionMs: Distribution
  queries: Distribution
  serverErrors: number
}

function createRouteAggregate(): RouteAggregate {
  return {
    wallMs: createDistribution(),
    dbSumMs: createDistribution(),
    dbUnionMs: createDistribution(),
    queries: createDistribution(),
    serverErrors: 0,
  }
}

export type ApmStubSnapshot = {
  queriesObserved: number
  queriesInRequests: number
  requestsFinalized: number
  fingerprints: number
  fingerprintOverflow: number
  routes: number
  routeOverflow: number
  observerErrors: number
  approxBytes: number
}

export type ApmStub = {
  readonly poolObserver: PoolQueryObserver<QueryToken | null>
  readonly requestObserver: RequestObserver
  readonly fingerprints: KeyedAggregate<Distribution>
  readonly routes: KeyedAggregate<RouteAggregate>
  snapshot(): ApmStubSnapshot
}

export type ApmStubOptions = {
  maxKeys?: number
  now?: () => number
}

export function fingerprintStatement(text: string | null): string {
  if (text === null) return REDACTED_SQL_STATEMENT
  return sanitizeSqlStatement(text, { collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES })
    ?? REDACTED_SQL_STATEMENT
}

export function createApmStub(options: ApmStubOptions = {}): ApmStub {
  const maxKeys = options.maxKeys ?? APM_STUB_MAX_KEYS
  const now = options.now ?? (() => performance.now())
  const fingerprints = createKeyedAggregate(maxKeys, createDistribution)
  const routes = createKeyedAggregate(maxKeys, createRouteAggregate)
  const counters = { queriesObserved: 0, queriesInRequests: 0, requestsFinalized: 0 }

  const poolObserver: PoolQueryObserver<QueryToken | null> = {
    queryStarted(startedAt) {
      const timeline = peekRequestScopeSlot<RequestTimeline>(REQUEST_TIMELINE_SLOT)
      if (!timeline || timeline.closed) return null
      const index = timeline.bounds.length
      timeline.bounds.push(startedAt, Number.NaN)
      return { timeline, index }
    },
    queryFinished(token, text, startedAt, finishedAt) {
      counters.queriesObserved += 1
      recordDistribution(fingerprints.resolve(fingerprintStatement(text)), finishedAt - startedAt)
      if (token && !token.timeline.closed) {
        token.timeline.bounds[token.index + 1] = finishedAt
        counters.queriesInRequests += 1
      }
    },
  }

  const finalizeRequest = (timeline: RequestTimeline, method: string, route: string, status: number) => {
    if (timeline.closed) return
    const endedAt = now()
    timeline.closed = true
    const summary = summarizeIntervals(timeline.bounds, timeline.startedAt, endedAt)
    timeline.bounds.length = 0
    const aggregate = routes.resolve(`${method} ${route}`)
    recordDistribution(aggregate.wallMs, endedAt - timeline.startedAt)
    recordDistribution(aggregate.dbSumMs, summary.sumMs)
    recordDistribution(aggregate.dbUnionMs, summary.unionMs)
    recordDistribution(aggregate.queries, summary.count)
    if (status >= 500) aggregate.serverErrors += 1
    counters.requestsFinalized += 1
  }

  const requestObserver: RequestObserver = {
    startRequest(): ObservedRequest | null {
      const timeline: RequestTimeline = { startedAt: now(), closed: false, bounds: [] }
      const stored = getRequestScopeSlot<RequestTimeline>(REQUEST_TIMELINE_SLOT, () => timeline)
      if (stored !== timeline) return null
      return { finish: (method, route, status) => finalizeRequest(timeline, method, route, status) }
    },
  }

  const snapshot = (): ApmStubSnapshot => {
    const fingerprintEntries = fingerprints.entries.size
    const routeEntries = routes.entries.size
    const approxBytes = fingerprints.keyBytes
      + fingerprintEntries * (MAP_ENTRY_BYTES + DISTRIBUTION_BYTES)
      + routes.keyBytes
      + routeEntries * (MAP_ENTRY_BYTES + ROUTE_ENTRY_BYTES + 4 * DISTRIBUTION_BYTES)
    return {
      queriesObserved: counters.queriesObserved,
      queriesInRequests: counters.queriesInRequests,
      requestsFinalized: counters.requestsFinalized,
      fingerprints: fingerprints.keyCount,
      fingerprintOverflow: fingerprints.overflowCount,
      routes: routes.keyCount,
      routeOverflow: routes.overflowCount,
      observerErrors: readPoolQueryObserverErrorCount() + readRequestObserverErrorCount(),
      approxBytes,
    }
  }

  return { poolObserver, requestObserver, fingerprints, routes, snapshot }
}

type ApmStubRegistration = {
  stub: ApmStub
  dispose: () => void
}

type GlobalWithApmStub = typeof globalThis & {
  [STUB_REGISTRATION_KEY]?: ApmStubRegistration
}

const logger = createLogger('apm-stub')

/**
 * Register the stub on the shared pool/request seams. Must run before the
 * runtime pool is created (Next `instrumentation.ts` / CLI bootstrap do).
 * Idempotent per process.
 */
export function registerApmStub(host: string, options: ApmStubOptions & { logIntervalMs?: number } = {}): ApmStub {
  const scope = globalThis as GlobalWithApmStub
  const existing = scope[STUB_REGISTRATION_KEY]
  if (existing) return existing.stub
  const stub = createApmStub(options)
  const disposePool = registerPoolQueryObserver(stub.poolObserver)
  const disposeRequest = registerRequestObserver(stub.requestObserver)
  const logIntervalMs = options.logIntervalMs ?? APM_STUB_LOG_INTERVAL_MS
  const timer = setInterval(() => logger.info('APM stub stats', { host, pid: process.pid, ...stub.snapshot() }), logIntervalMs)
  timer.unref?.()
  scope[STUB_REGISTRATION_KEY] = {
    stub,
    dispose: () => {
      clearInterval(timer)
      disposePool()
      disposeRequest()
      delete scope[STUB_REGISTRATION_KEY]
    },
  }
  logger.info('APM stub enabled', {
    host,
    pid: process.pid,
    maxKeys: options.maxKeys ?? APM_STUB_MAX_KEYS,
    logIntervalMs,
  })
  return stub
}

export function disposeApmStub(): void {
  const scope = globalThis as GlobalWithApmStub
  scope[STUB_REGISTRATION_KEY]?.dispose()
}
