/**
 * Variant D Phase 0 collector (poc/apm-phase0 branch only, never merged).
 *
 * Builds on the V4 hot-path stub: 100% fingerprinting of runtime-pool queries,
 * per-request interval union, plus what the stub lacked — a double-buffered
 * time window (swapped once per bucket), tail-sampled slow requests/queries,
 * generic custom metrics with cardinality limits, a byte counter for the
 * buffer, and conversion of a closed window into rows for the APM database.
 */
import { createHash, randomUUID } from 'node:crypto'
import { getRequestScopeSlot, peekRequestScopeSlot } from '@open-mercato/shared/lib/di/request-scope'
import type { PoolQueryObserver } from '@open-mercato/shared/lib/observability/poolQueryObserver'
import type { ObservedRequest, RequestObserver } from '@open-mercato/shared/lib/observability/requestObserver'
import type { TelemetryMetricObserver, TelemetryMetricPoint } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  createDistribution,
  fingerprintStatement,
  recordDistribution,
  summarizeIntervals,
  type Distribution,
} from './apm-stub'
import type { ApmConfig } from './apm-config'

export const APM_OVERFLOW_KEY = '__other__'
const REQUEST_TIMELINE_SLOT = Symbol.for('open-mercato.perf.apm.requestTimeline')
const DISTRIBUTION_BYTES = 256
const MAP_ENTRY_BYTES = 48
const METRIC_SERIES_BYTES = 96
const SAMPLE_BYTES = 256
export const BUCKET_ROW_BASE_BYTES = 320
export const SAMPLE_ROW_BASE_BYTES = 256

export type BucketRow = {
  bucketTs: number
  seriesId: string
  signalType: 'http' | 'sql' | 'metric' | 'apm' | 'tenant'
  metricName: string
  targetKey: string
  variant: string
  count: number
  sum: number
  min: number | null
  max: number | null
  buckets: number[] | null
  partial: boolean
}

export type SampleRow = {
  sampleId: string
  occurredAt: number
  kind: 'request' | 'query'
  targetKey: string
  durationMs: number
  status: number | null
  dbUnionMs: number | null
  queryCount: number | null
  traceId: string | null
}

export type ApmBatch = {
  buckets: BucketRow[]
  samples: SampleRow[]
  bytes: number
}

type KeyedEntries<T> = {
  entries: Map<string, T>
  keyCount: number
  keyBytes: number
  overflowHits: number
}

function createKeyed<T>(): KeyedEntries<T> {
  return { entries: new Map(), keyCount: 0, keyBytes: 0, overflowHits: 0 }
}

function resolveKeyed<T>(keyed: KeyedEntries<T>, key: string, maxKeys: number, maxKeyBytes: number, create: () => T): T {
  const existing = keyed.entries.get(key)
  if (existing !== undefined) return existing
  const keyBytes = key.length * 2
  if (keyed.keyCount < maxKeys && keyed.keyBytes + keyBytes <= maxKeyBytes) {
    const created = create()
    keyed.entries.set(key, created)
    keyed.keyCount += 1
    keyed.keyBytes += keyBytes
    return created
  }
  keyed.overflowHits += 1
  let overflow = keyed.entries.get(APM_OVERFLOW_KEY)
  if (overflow === undefined) {
    overflow = create()
    keyed.entries.set(APM_OVERFLOW_KEY, overflow)
  }
  return overflow
}

type QueryAggregate = { duration: Distribution; failures: number }

type RouteAggregate = {
  wallMs: Distribution
  dbSumMs: Distribution
  dbUnionMs: Distribution
  queries: Distribution
  serverErrors: number
}

type TenantAggregate = {
  wallMs: Distribution
  dbUnionMs: Distribution
  serverErrors: number
  conflicts: number
}

type MetricSeries = {
  kind: TelemetryMetricPoint['kind']
  count: number
  sum: number
  min: number
  max: number
}

type MetricFamily = {
  series: KeyedEntries<MetricSeries>
}

type Window = {
  startedAt: number
  routes: KeyedEntries<RouteAggregate>
  fingerprints: KeyedEntries<QueryAggregate>
  metrics: KeyedEntries<MetricFamily>
  tenants: KeyedEntries<TenantAggregate>
  requestsWithoutTenant: number
  samples: SampleRow[]
  samplesDropped: number
  queriesObserved: number
  requestsFinalized: number
}

function createWindow(startedAt: number): Window {
  return {
    startedAt,
    routes: createKeyed(),
    fingerprints: createKeyed(),
    metrics: createKeyed(),
    tenants: createKeyed(),
    requestsWithoutTenant: 0,
    samples: [],
    samplesDropped: 0,
    queriesObserved: 0,
    requestsFinalized: 0,
  }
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

function createTenantAggregate(): TenantAggregate {
  return { wallMs: createDistribution(), dbUnionMs: createDistribution(), serverErrors: 0, conflicts: 0 }
}

function createQueryAggregate(): QueryAggregate {
  return { duration: createDistribution(), failures: 0 }
}

function createMetricFamily(): MetricFamily {
  return { series: createKeyed() }
}

type RequestTimeline = {
  startedAt: number
  closed: boolean
  bounds: number[]
}

type QueryToken = { timeline: RequestTimeline; index: number } | null

export function buildLabelKey(labels: TelemetryMetricPoint['labels']): string {
  if (!labels) return ''
  const keys = Object.keys(labels)
  if (keys.length === 0) return ''
  if (keys.length > 1) keys.sort()
  let key = ''
  for (const name of keys) {
    const value = labels[name]
    if (value === undefined) continue
    key = key ? `${key},${name}=${String(value)}` : `${name}=${String(value)}`
  }
  return key
}

export function computeSeriesId(signalType: string, metricName: string, targetKey: string, variant: string): string {
  const digest = createHash('sha1').update(`${signalType}\u0000${metricName}\u0000${targetKey}\u0000${variant}`).digest()
  return digest.readBigInt64BE(0).toString()
}

export type ApmCompletenessCounters = {
  droppedRows: number
  droppedSamples: number
  flushFailures: number
  breakerOpenMs: number
  pendingBytes: number
}

export type ApmCollectorStats = {
  windowBytes: number
  routes: number
  fingerprints: number
  metricNames: number
  overflowHits: number
  queriesObserved: number
  requestsFinalized: number
  fingerprintCacheHits: number
  fingerprintCacheMisses: number
  windowsClosed: number
  tenants: number
  tenantOverflowHits: number
  requestsWithoutTenant: number
}

export type ApmCollector = {
  readonly poolObserver: PoolQueryObserver<QueryToken>
  readonly requestObserver: RequestObserver
  readonly metricObserver: TelemetryMetricObserver
  rotate(nowEpochMs: number, partial: boolean, completeness: ApmCompletenessCounters, observerErrors: number): ApmBatch
  stats(): ApmCollectorStats
}

export type ApmCollectorOptions = {
  now?: () => number
  epochNow?: () => number
  traceIdProvider?: () => string | null
}

const TRACEPARENT_PATTERN = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/

export function traceIdFromCarrier(carrier: Record<string, string> | undefined): string | null {
  const match = carrier?.traceparent ? TRACEPARENT_PATTERN.exec(carrier.traceparent) : null
  return match ? match[1] : null
}

function estimateWindowBytes(window: Window): number {
  let metricSeries = 0
  let metricKeyBytes = window.metrics.keyBytes
  for (const family of window.metrics.entries.values()) {
    metricSeries += family.series.entries.size
    metricKeyBytes += family.series.keyBytes
  }
  return window.fingerprints.keyBytes
    + window.fingerprints.entries.size * (MAP_ENTRY_BYTES + DISTRIBUTION_BYTES)
    + window.routes.keyBytes
    + window.routes.entries.size * (MAP_ENTRY_BYTES + 4 * DISTRIBUTION_BYTES)
    + metricKeyBytes
    + metricSeries * (MAP_ENTRY_BYTES + METRIC_SERIES_BYTES)
    + window.tenants.keyBytes
    + window.tenants.entries.size * (MAP_ENTRY_BYTES + 2 * DISTRIBUTION_BYTES)
    + window.samples.length * SAMPLE_BYTES
}

export function createApmCollector(config: ApmConfig, options: ApmCollectorOptions = {}): ApmCollector {
  const now = options.now ?? (() => performance.now())
  const epochNow = options.epochNow ?? (() => Date.now())
  const traceIdProvider = options.traceIdProvider ?? (() => null)
  let window = createWindow(Math.floor(epochNow() / config.bucketMs) * config.bucketMs)
  const fingerprintCache = new Map<string, string>()
  const cacheCounters = { hits: 0, misses: 0 }
  let windowsClosed = 0

  const fingerprint = (text: string | null): string => {
    if (text === null || config.fingerprintCacheSize === 0 || text.length > config.fingerprintCacheMaxTextLength) {
      return truncateKey(fingerprintStatement(text))
    }
    const cached = fingerprintCache.get(text)
    if (cached !== undefined) {
      cacheCounters.hits += 1
      fingerprintCache.delete(text)
      fingerprintCache.set(text, cached)
      return cached
    }
    cacheCounters.misses += 1
    const computed = truncateKey(fingerprintStatement(text))
    if (fingerprintCache.size >= config.fingerprintCacheSize) {
      const oldest = fingerprintCache.keys().next()
      if (!oldest.done) fingerprintCache.delete(oldest.value)
    }
    fingerprintCache.set(text, computed)
    return computed
  }

  const truncateKey = (key: string): string =>
    key.length > config.maxSqlKeyLength ? key.slice(0, config.maxSqlKeyLength) : key

  const pushSample = (sample: Omit<SampleRow, 'sampleId' | 'occurredAt' | 'traceId'>) => {
    if (window.samples.length >= config.maxSamplesPerWindow) {
      window.samplesDropped += 1
      return
    }
    window.samples.push({
      ...sample,
      sampleId: randomUUID(),
      occurredAt: epochNow(),
      traceId: traceIdProvider() ?? null,
    })
  }

  const poolObserver: PoolQueryObserver<QueryToken> = {
    queryStarted(startedAt) {
      const timeline = peekRequestScopeSlot<RequestTimeline>(REQUEST_TIMELINE_SLOT)
      if (!timeline || timeline.closed) return null
      const index = timeline.bounds.length
      timeline.bounds.push(startedAt, Number.NaN)
      return { timeline, index }
    },
    queryFinished(token, text, startedAt, finishedAt, failed) {
      const current = window
      current.queriesObserved += 1
      const durationMs = finishedAt - startedAt
      const key = fingerprint(text)
      const aggregate = resolveKeyed(current.fingerprints, key, config.maxFingerprints, config.maxFingerprintKeyBytes, createQueryAggregate)
      recordDistribution(aggregate.duration, durationMs)
      if (failed) aggregate.failures += 1
      if (durationMs >= config.slowQueryMs) {
        pushSample({ kind: 'query', targetKey: key, durationMs, status: failed ? 1 : 0, dbUnionMs: null, queryCount: null })
      }
      if (token && !token.timeline.closed) token.timeline.bounds[token.index + 1] = finishedAt
    },
  }

  const finalizeRequest = (timeline: RequestTimeline, method: string, route: string, status: number, tenantId: string | null | undefined) => {
    if (timeline.closed) return
    const endedAt = now()
    timeline.closed = true
    const summary = summarizeIntervals(timeline.bounds, timeline.startedAt, endedAt)
    timeline.bounds.length = 0
    const current = window
    const routeKey = `${method} ${route}`
    const aggregate = resolveKeyed(current.routes, routeKey, config.maxRoutes, Number.POSITIVE_INFINITY, createRouteAggregate)
    const wallMs = endedAt - timeline.startedAt
    recordDistribution(aggregate.wallMs, wallMs)
    recordDistribution(aggregate.dbSumMs, summary.sumMs)
    recordDistribution(aggregate.dbUnionMs, summary.unionMs)
    recordDistribution(aggregate.queries, summary.count)
    if (status >= 500) aggregate.serverErrors += 1
    current.requestsFinalized += 1
    if (config.tenantHealth) {
      if (tenantId) {
        const tenant = resolveKeyed(current.tenants, tenantId, config.maxTenants, Number.POSITIVE_INFINITY, createTenantAggregate)
        recordDistribution(tenant.wallMs, wallMs)
        recordDistribution(tenant.dbUnionMs, summary.unionMs)
        if (status >= 500) tenant.serverErrors += 1
        else if (status === 409) tenant.conflicts += 1
      } else {
        current.requestsWithoutTenant += 1
      }
    }
    if (wallMs >= config.slowRequestMs || status >= 500) {
      pushSample({ kind: 'request', targetKey: routeKey, durationMs: wallMs, status, dbUnionMs: summary.unionMs, queryCount: summary.count })
    }
  }

  const requestObserver: RequestObserver = {
    startRequest(): ObservedRequest | null {
      const timeline: RequestTimeline = { startedAt: now(), closed: false, bounds: [] }
      const stored = getRequestScopeSlot<RequestTimeline>(REQUEST_TIMELINE_SLOT, () => timeline)
      if (stored !== timeline) return null
      return { finish: (method, route, status, tenantId) => finalizeRequest(timeline, method, route, status, tenantId) }
    },
  }

  const metricObserver: TelemetryMetricObserver = (point) => {
    if (!Number.isFinite(point.value)) return
    const current = window
    const family = resolveKeyed(current.metrics, point.name, config.maxMetricNames, Number.POSITIVE_INFINITY, createMetricFamily)
    const labelKey = buildLabelKey(point.labels)
    const series = resolveKeyed(family.series, labelKey, config.maxMetricLabelValues, Number.POSITIVE_INFINITY, () => ({
      kind: point.kind,
      count: 0,
      sum: 0,
      min: Number.POSITIVE_INFINITY,
      max: Number.NEGATIVE_INFINITY,
    }))
    series.count += 1
    series.sum += point.value
    if (point.value < series.min) series.min = point.value
    if (point.value > series.max) series.max = point.value
  }

  const rotate = (
    nowEpochMs: number,
    partial: boolean,
    completeness: ApmCompletenessCounters,
    observerErrors: number,
  ): ApmBatch => {
    const closed = window
    window = createWindow(Math.floor(nowEpochMs / config.bucketMs) * config.bucketMs)
    windowsClosed += 1
    const bucketTs = closed.startedAt
    const rows: BucketRow[] = []
    let bytes = 0
    const push = (
      signalType: BucketRow['signalType'],
      metricName: string,
      targetKey: string,
      variant: string,
      values: { count: number; sum: number; min?: number | null; max?: number | null; buckets?: number[] | null },
    ) => {
      rows.push({
        bucketTs,
        seriesId: computeSeriesId(signalType, metricName, targetKey, variant),
        signalType,
        metricName,
        targetKey,
        variant,
        count: values.count,
        sum: values.sum,
        min: values.min ?? null,
        max: values.max ?? null,
        buckets: values.buckets ?? null,
        partial,
      })
      bytes += BUCKET_ROW_BASE_BYTES + (metricName.length + targetKey.length + variant.length) * 2
    }
    const pushDistribution = (signalType: BucketRow['signalType'], metricName: string, targetKey: string, variant: string, distribution: Distribution) => {
      push(signalType, metricName, targetKey, variant, {
        count: distribution.count,
        sum: distribution.sum,
        buckets: Array.from(distribution.buckets),
      })
    }
    for (const [route, aggregate] of closed.routes.entries) {
      pushDistribution('http', 'http.server.duration', route, 'wall_ms', aggregate.wallMs)
      pushDistribution('http', 'http.server.db_time', route, 'sum_ms', aggregate.dbSumMs)
      pushDistribution('http', 'http.server.db_time', route, 'union_ms', aggregate.dbUnionMs)
      pushDistribution('http', 'http.server.query_count', route, 'all', aggregate.queries)
      if (aggregate.serverErrors > 0) push('http', 'http.server.errors', route, '5xx', { count: aggregate.serverErrors, sum: aggregate.serverErrors })
    }
    for (const [statement, aggregate] of closed.fingerprints.entries) {
      pushDistribution('sql', 'db.query.duration', statement, 'all', aggregate.duration)
      if (aggregate.failures > 0) push('sql', 'db.query.failures', statement, 'failed', { count: aggregate.failures, sum: aggregate.failures })
    }
    for (const [name, family] of closed.metrics.entries) {
      for (const [labelKey, series] of family.series.entries) {
        push('metric', name, labelKey, series.kind, { count: series.count, sum: series.sum, min: series.min, max: series.max })
      }
    }
    for (const [tenantId, aggregate] of closed.tenants.entries) {
      pushDistribution('tenant', 'tenant.http.duration', tenantId, 'wall_ms', aggregate.wallMs)
      pushDistribution('tenant', 'tenant.http.db_time', tenantId, 'union_ms', aggregate.dbUnionMs)
      if (aggregate.serverErrors > 0) push('tenant', 'tenant.http.errors', tenantId, '5xx', { count: aggregate.serverErrors, sum: aggregate.serverErrors })
      if (aggregate.conflicts > 0) push('tenant', 'tenant.http.conflicts', tenantId, '409', { count: aggregate.conflicts, sum: aggregate.conflicts })
    }
    const overflowHits = closed.routes.overflowHits + closed.fingerprints.overflowHits + closed.metrics.overflowHits
      + Array.from(closed.metrics.entries.values()).reduce((total, family) => total + family.series.overflowHits, 0)
    const gauges: Array<[string, number]> = [
      ['apm_dropped_events', completeness.droppedRows],
      ['apm_dropped_samples', completeness.droppedSamples + closed.samplesDropped],
      ['apm_flush_failures', completeness.flushFailures],
      ['apm_circuit_breaker_open_ms', completeness.breakerOpenMs],
      ['apm_cardinality_overflow_hits', overflowHits],
      ['apm_buffer_bytes', estimateWindowBytes(closed) + completeness.pendingBytes],
      ['apm_fingerprint_cache_hits', cacheCounters.hits],
      ['apm_fingerprint_cache_misses', cacheCounters.misses],
      ['apm_observer_errors', observerErrors],
      ['apm_queries_observed', closed.queriesObserved],
      ['apm_requests_finalized', closed.requestsFinalized],
    ]
    if (config.tenantHealth) {
      gauges.push(
        ['apm_tenants_tracked', closed.tenants.keyCount],
        ['apm_tenant_overflow_hits', closed.tenants.overflowHits],
        ['apm_requests_without_tenant', closed.requestsWithoutTenant],
      )
    }
    for (const [name, value] of gauges) push('apm', name, '', 'gauge', { count: 1, sum: value })
    const samples = closed.samples
    bytes += samples.reduce((total, sample) => total + SAMPLE_ROW_BASE_BYTES + sample.targetKey.length * 2, 0)
    return { buckets: rows, samples, bytes }
  }

  const stats = (): ApmCollectorStats => ({
    windowBytes: estimateWindowBytes(window),
    routes: window.routes.keyCount,
    fingerprints: window.fingerprints.keyCount,
    metricNames: window.metrics.keyCount,
    overflowHits: window.routes.overflowHits + window.fingerprints.overflowHits + window.metrics.overflowHits,
    queriesObserved: window.queriesObserved,
    requestsFinalized: window.requestsFinalized,
    fingerprintCacheHits: cacheCounters.hits,
    fingerprintCacheMisses: cacheCounters.misses,
    windowsClosed,
    tenants: window.tenants.keyCount,
    tenantOverflowHits: window.tenants.overflowHits,
    requestsWithoutTenant: window.requestsWithoutTenant,
  })

  return { poolObserver, requestObserver, metricObserver, rotate, stats }
}
