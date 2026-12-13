import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { hasPoolQueryObserver } from '@open-mercato/shared/lib/observability/poolQueryObserver'
import { finishObservedRequest, hasRequestObserver, startObservedRequest } from '@open-mercato/shared/lib/observability/requestObserver'
import { recordTelemetryMetric } from '@open-mercato/shared/lib/telemetry/runtime'
import { APM_DEFAULTS, resolveApmConfig, resolveTenantHealthFlag, type ApmConfig } from '../perf/apm-config'
import {
  APM_OVERFLOW_KEY,
  buildLabelKey,
  computeSeriesId,
  createApmCollector,
  traceIdFromCarrier,
  type ApmBatch,
  type BucketRow,
} from '../perf/apm-collector'
import { createApmFlusher, createCircuitBreaker, withTimeout, type ApmSink } from '../perf/apm-flusher'
import { buildInsert, createPgApmSink } from '../perf/apm-pg-sink'
import { getApmRegistration, registerApm } from '../perf/apm-runtime'
import { createTenantHealthAggregate, TENANT_OVERFLOW_KEY } from '../perf/tenant-health'

const ZERO_COMPLETENESS = { droppedRows: 0, droppedSamples: 0, flushFailures: 0, breakerOpenMs: 0, pendingBytes: 0 }

function config(overrides: Partial<ApmConfig> = {}): ApmConfig {
  return { ...APM_DEFAULTS, ...overrides }
}

function batch(rows: number, bytes = 1_000): ApmBatch {
  const bucket: BucketRow = {
    bucketTs: 0, seriesId: '1', signalType: 'apm', metricName: 'x', targetKey: '', variant: 'gauge',
    count: 1, sum: 1, min: null, max: null, buckets: null, partial: false,
  }
  return { buckets: Array.from({ length: rows }, () => bucket), samples: [], bytes }
}

function findRow(rows: BucketRow[], predicate: (row: BucketRow) => boolean): BucketRow | undefined {
  return rows.find(predicate)
}

describe('resolveApmConfig', () => {
  it('uses the report defaults', () => {
    expect(resolveApmConfig({})).toEqual(APM_DEFAULTS)
  })

  it('reads overrides and ignores invalid values', () => {
    const resolved = resolveApmConfig({ OM_APM_DATABASE_URL: ' postgres://apm ', OM_APM_BUCKET_MS: '10000', OM_APM_IO_TIMEOUT_MS: 'abc' })
    expect(resolved.databaseUrl).toBe('postgres://apm')
    expect(resolved.bucketMs).toBe(10_000)
    expect(resolved.ioTimeoutMs).toBe(3_000)
  })
})

describe('circuit breaker', () => {
  it('opens after the failure threshold and doubles the open time up to the cap', () => {
    const breaker = createCircuitBreaker({ failureThreshold: 3, openMs: 30_000, maxOpenMs: 100_000 })
    expect(breaker.recordFailure(0)).toBe(false)
    expect(breaker.recordFailure(1)).toBe(false)
    expect(breaker.recordFailure(2)).toBe(true)
    expect(breaker.state(10)).toBe('open')
    expect(breaker.canAttempt(10)).toBe(false)
    expect(breaker.state(30_002)).toBe('half-open')
    expect(breaker.openMsTotal(40_002)).toBe(40_000)
    expect(breaker.canAttempt(30_002)).toBe(true)
    expect(breaker.canAttempt(30_003)).toBe(false)
    expect(breaker.recordFailure(30_004)).toBe(true)
    expect(breaker.state(90_003)).toBe('open')
    expect(breaker.state(90_005)).toBe('half-open')
    breaker.canAttempt(90_005)
    breaker.recordFailure(90_005)
    expect(breaker.state(190_004)).toBe('open')
    expect(breaker.state(190_006)).toBe('half-open')
    breaker.canAttempt(190_006)
    breaker.recordSuccess(190_006)
    expect(breaker.state(190_007)).toBe('closed')
    expect(breaker.opens()).toBe(3)
    expect(breaker.openMsTotal(200_000)).toBe(190_004)
  })

  it('resets the failure streak on success', () => {
    const breaker = createCircuitBreaker({ failureThreshold: 2, openMs: 1_000, maxOpenMs: 2_000 })
    breaker.recordFailure(0)
    breaker.recordSuccess(1)
    expect(breaker.recordFailure(2)).toBe(false)
  })
})

describe('APM flusher', () => {
  it('writes batches in order and counts flushed rows', async () => {
    const written: number[] = []
    const sink: ApmSink = { write: async (value) => { written.push(value.buckets.length) }, close: async () => {} }
    const flusher = createApmFlusher({ sink, breaker: createCircuitBreaker({ failureThreshold: 3, openMs: 1_000, maxOpenMs: 2_000 }), maxPendingBytes: 10_000, ioTimeoutMs: 1_000 })
    flusher.enqueue(batch(2))
    flusher.enqueue(batch(3))
    await flusher.flush()
    expect(written).toEqual([2, 3])
    expect(flusher.counters()).toMatchObject({ flushedRows: 5, pendingBatches: 0, pendingBytes: 0, breakerState: 'closed' })
  })

  it('drops the oldest batch when the byte cap is exceeded', () => {
    const sink: ApmSink = { write: async () => {}, close: async () => {} }
    const flusher = createApmFlusher({ sink, breaker: createCircuitBreaker({ failureThreshold: 3, openMs: 1_000, maxOpenMs: 2_000 }), maxPendingBytes: 2_500, ioTimeoutMs: 1_000 })
    flusher.enqueue(batch(1))
    flusher.enqueue(batch(2))
    flusher.enqueue(batch(4))
    expect(flusher.counters()).toMatchObject({ pendingBatches: 2, pendingBytes: 2_000, droppedRows: 1, droppedBatches: 1 })
  })

  it('fails open: keeps a failed batch for retry, then releases every buffer when the breaker opens', async () => {
    let clock = 0
    const sink: ApmSink = { write: async () => { throw new Error('connection refused') }, close: async () => {} }
    const states: string[] = []
    const flusher = createApmFlusher({
      sink,
      breaker: createCircuitBreaker({ failureThreshold: 3, openMs: 30_000, maxOpenMs: 300_000 }),
      maxPendingBytes: 1_000_000,
      ioTimeoutMs: 1_000,
      now: () => clock,
      onStateChange: ({ state }) => states.push(state),
    })
    flusher.enqueue(batch(5))
    await flusher.flush()
    expect(flusher.counters()).toMatchObject({ pendingBatches: 1, flushFailures: 1 })
    flusher.enqueue(batch(5))
    await flusher.flush()
    await flusher.flush()
    expect(states).toEqual(['open'])
    expect(flusher.counters()).toMatchObject({ pendingBatches: 0, pendingBytes: 0, droppedRows: 10, flushFailures: 3, breakerState: 'open' })
    clock = 10_000
    flusher.enqueue(batch(7))
    expect(flusher.counters()).toMatchObject({ pendingBatches: 0, droppedRows: 17 })
  })

  it('treats a hanging write as a timeout and recovers after the breaker half-opens', async () => {
    let clock = 0
    let healthy = false
    const sink: ApmSink = {
      write: () => (healthy ? Promise.resolve() : new Promise<void>(() => {})),
      close: async () => {},
    }
    const flusher = createApmFlusher({
      sink,
      breaker: createCircuitBreaker({ failureThreshold: 1, openMs: 1_000, maxOpenMs: 2_000 }),
      maxPendingBytes: 1_000_000,
      ioTimeoutMs: 20,
      now: () => clock,
    })
    flusher.enqueue(batch(1))
    await flusher.flush()
    expect(flusher.counters()).toMatchObject({ breakerState: 'open', droppedRows: 1 })
    expect(flusher.counters().lastError).toContain('exceeded 20 ms')
    clock = 1_500
    healthy = true
    flusher.enqueue(batch(2))
    await flusher.flush()
    expect(flusher.counters()).toMatchObject({ breakerState: 'closed', flushedRows: 2, lastError: null })
  })

  it('drops everything when there is no sink', () => {
    const flusher = createApmFlusher({ sink: null, breaker: createCircuitBreaker({ failureThreshold: 1, openMs: 1_000, maxOpenMs: 1_000 }), maxPendingBytes: 1_000, ioTimeoutMs: 10 })
    flusher.enqueue(batch(3))
    expect(flusher.counters()).toMatchObject({ droppedRows: 3, pendingBatches: 0 })
  })

  it('withTimeout rejects slow promises and passes fast ones through', async () => {
    await expect(withTimeout(Promise.resolve(1), 50)).resolves.toBe(1)
    await expect(withTimeout(new Promise(() => {}), 10)).rejects.toThrow('exceeded 10 ms')
  })
})

describe('APM collector', () => {
  it('aggregates requests, queries and metrics into one window and emits rows on rotate', async () => {
    const collector = createApmCollector(config({ slowRequestMs: 0, slowQueryMs: 1_000 }), { epochNow: () => 120_500 })
    await runInOwnedRequestScope(async () => {
      const handle = collector.requestObserver.startRequest()
      const startedAt = performance.now()
      const token = collector.poolObserver.queryStarted(startedAt)
      collector.poolObserver.queryFinished(token, "select * from items where id = 'a'", startedAt, startedAt + 5, false)
      collector.poolObserver.queryFinished(null, "select * from items where id = 'b'", 0, 7, true)
      handle?.finish('GET', '/api/items', 503)
    })
    collector.metricObserver({ kind: 'counter', name: 'om.cache.operations', value: 2, labels: { result: 'hit' } })
    collector.metricObserver({ kind: 'counter', name: 'om.cache.operations', value: 3, labels: { result: 'hit' } })
    const result = collector.rotate(180_100, false, { ...ZERO_COMPLETENESS, droppedRows: 4 }, 0)
    const sql = findRow(result.buckets, (row) => row.signalType === 'sql' && row.metricName === 'db.query.duration')
    expect(sql).toMatchObject({ bucketTs: 120_000, count: 2 })
    expect(sql?.buckets).toHaveLength(15)
    expect(findRow(result.buckets, (row) => row.metricName === 'db.query.failures')?.count).toBe(1)
    expect(findRow(result.buckets, (row) => row.metricName === 'http.server.duration')).toMatchObject({ targetKey: 'GET /api/items', count: 1 })
    expect(findRow(result.buckets, (row) => row.metricName === 'http.server.query_count')?.sum).toBe(1)
    expect(findRow(result.buckets, (row) => row.metricName === 'http.server.errors')?.count).toBe(1)
    expect(findRow(result.buckets, (row) => row.signalType === 'metric')).toMatchObject({ metricName: 'om.cache.operations', targetKey: 'result=hit', count: 2, sum: 5, min: 2, max: 3 })
    expect(findRow(result.buckets, (row) => row.metricName === 'apm_dropped_events')?.sum).toBe(4)
    expect(result.samples).toHaveLength(1)
    expect(result.samples[0]).toMatchObject({ kind: 'request', targetKey: 'GET /api/items', status: 503, queryCount: 1 })
    expect(result.samples[0].traceId).toBeNull()
    expect(result.bytes).toBeGreaterThan(0)
    const next = collector.rotate(240_000, true, ZERO_COMPLETENESS, 0)
    expect(next.buckets.every((row) => row.signalType === 'apm' && row.partial && row.bucketTs === 180_000)).toBe(true)
  })

  it('caps fingerprints, routes, metric names and label values into __other__', () => {
    const collector = createApmCollector(config({ maxFingerprints: 2, maxRoutes: 1, maxMetricNames: 1, maxMetricLabelValues: 2 }))
    for (const table of ['a', 'b', 'c', 'd']) collector.poolObserver.queryFinished(null, `select * from ${table}`, 0, 1, false)
    for (const value of ['x', 'y', 'z']) collector.metricObserver({ kind: 'counter', name: 'one', value: 1, labels: { kind: value } })
    collector.metricObserver({ kind: 'counter', name: 'two', value: 1 })
    expect(collector.stats().fingerprints).toBe(2)
    const rows = collector.rotate(Date.now(), false, ZERO_COMPLETENESS, 0).buckets
    expect(findRow(rows, (row) => row.signalType === 'sql' && row.targetKey === APM_OVERFLOW_KEY)?.count).toBe(2)
    expect(findRow(rows, (row) => row.signalType === 'metric' && row.metricName === APM_OVERFLOW_KEY)?.count).toBe(1)
    expect(findRow(rows, (row) => row.signalType === 'metric' && row.metricName === 'one' && row.targetKey === APM_OVERFLOW_KEY)?.count).toBe(1)
    expect(findRow(rows, (row) => row.metricName === 'apm_cardinality_overflow_hits')?.sum).toBe(4)
  })

  it('truncates long SQL keys and serves repeated texts from the LRU cache', () => {
    const collector = createApmCollector(config({ maxSqlKeyLength: 64, fingerprintCacheSize: 1 }))
    const longText = `select ${'"column_name", '.repeat(50)} 1 from t`
    collector.poolObserver.queryFinished(null, longText, 0, 1, false)
    collector.poolObserver.queryFinished(null, longText, 0, 1, false)
    collector.poolObserver.queryFinished(null, 'select 2', 0, 1, false)
    collector.poolObserver.queryFinished(null, longText, 0, 1, false)
    expect(collector.stats()).toMatchObject({ fingerprintCacheHits: 1, fingerprintCacheMisses: 3 })
    const rows = collector.rotate(Date.now(), false, ZERO_COMPLETENESS, 0).buckets
    const sqlKeys = rows.filter((row) => row.signalType === 'sql').map((row) => row.targetKey)
    expect(Math.max(...sqlKeys.map((key) => key.length))).toBe(64)
  })

  it('records slow queries and caps samples per window', () => {
    const collector = createApmCollector(config({ slowQueryMs: 10, maxSamplesPerWindow: 2 }))
    for (let index = 0; index < 5; index += 1) collector.poolObserver.queryFinished(null, 'select pg_sleep(1)', 0, 50, false)
    const result = collector.rotate(Date.now(), false, ZERO_COMPLETENESS, 0)
    expect(result.samples).toHaveLength(2)
    expect(findRow(result.buckets, (row) => row.metricName === 'apm_dropped_samples')?.sum).toBe(3)
  })

  it('takes the trace id from a W3C traceparent when OTel is active', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    expect(traceIdFromCarrier({ traceparent: `00-${traceId}-00f067aa0ba902b7-01` })).toBe(traceId)
    expect(traceIdFromCarrier({})).toBeNull()
    const collector = createApmCollector(config({ slowQueryMs: 0 }), { traceIdProvider: () => traceId })
    collector.poolObserver.queryFinished(null, 'select 1', 0, 1, false)
    expect(collector.rotate(Date.now(), false, ZERO_COMPLETENESS, 0).samples[0].traceId).toBe(traceId)
  })

  it('leaves the trace id empty instead of inventing one when no trace is active', () => {
    const collector = createApmCollector(config({ slowQueryMs: 0 }), { traceIdProvider: () => null })
    collector.poolObserver.queryFinished(null, 'select 1', 0, 1, false)
    expect(collector.rotate(Date.now(), false, ZERO_COMPLETENESS, 0).samples[0].traceId).toBeNull()
  })

  it('derives a stable series id from the full tuple and sorted label keys', () => {
    expect(computeSeriesId('http', 'a', 'b', 'all')).toBe(computeSeriesId('http', 'a', 'b', 'all'))
    expect(computeSeriesId('http', 'a', 'b', 'all')).not.toBe(computeSeriesId('http', 'a', 'b', '2xx'))
    expect(buildLabelKey({ b: 1, a: 'x', c: undefined })).toBe('a=x,b=1')
    expect(buildLabelKey(undefined)).toBe('')
  })
})

describe('APM PostgreSQL sink', () => {
  it('builds a multi-row insert with ON CONFLICT DO NOTHING', () => {
    const insert = buildInsert('t', ['a', 'b'], [[1, 'x'], [2, null]], 'a')
    expect(insert.text).toBe('INSERT INTO t (a, b) VALUES ($1, $2), ($3, $4) ON CONFLICT (a) DO NOTHING')
    expect(insert.values).toEqual([1, 'x', 2, null])
  })

  it('creates the schema once, writes chunks and refuses a database with core tables', async () => {
    const statements: string[] = []
    let hasCore = false
    const client = {
      query: jest.fn(async (text: string) => {
        statements.push(text.split('(')[0].trim())
        return { rows: [{ database: 'apm', has_core_tables: hasCore }] }
      }),
      release: jest.fn(),
    }
    const pool = { connect: jest.fn(async () => client), on: jest.fn(), end: jest.fn(async () => {}) }
    const sink = createPgApmSink({
      connectionString: 'postgres://apm',
      instanceId: 'test',
      ioTimeoutMs: 1_000,
      poolMax: 1,
      createPool: () => pool as never,
    })
    await sink.write(batch(1_200))
    await sink.write(batch(1))
    expect(statements.filter((text) => text.startsWith('CREATE TABLE'))).toHaveLength(2)
    expect(statements.filter((text) => text.startsWith('INSERT INTO apm_buckets_1m'))).toHaveLength(4)
    expect(pool.on).toHaveBeenCalledWith('error', expect.any(Function))

    hasCore = true
    const guarded = createPgApmSink({ connectionString: 'postgres://app', instanceId: 'test', ioTimeoutMs: 1_000, poolMax: 1, createPool: () => pool as never })
    await expect(guarded.write(batch(1))).rejects.toThrow('guard L1')
    expect(guarded.guardFailed()).toBe(true)
    await sink.close()
    expect(pool.end).toHaveBeenCalled()
  })
})

describe('registerApm', () => {
  afterEach(async () => {
    await getApmRegistration()?.dispose()
  })

  it('registers every seam, flushes rotated windows to the sink and unregisters on dispose', async () => {
    const written: ApmBatch[] = []
    const registration = registerApm('test', { env: { OM_APM_STATS_LOG_MS: '600000' }, sink: { write: async (value) => { written.push(value) }, close: async () => {} } })
    expect(registerApm('test')).toBe(registration)
    expect(hasPoolQueryObserver()).toBe(true)
    expect(hasRequestObserver()).toBe(true)
    await runInOwnedRequestScope(async () => {
      const handle = startObservedRequest()
      finishObservedRequest(handle, 'GET', '/api/ping', 200)
    })
    recordTelemetryMetric({ kind: 'counter', name: 'om.custom.orders', value: 1 })
    await registration.rotateAndFlush(false)
    const rows = written.flatMap((value) => value.buckets)
    expect(rows.some((row) => row.targetKey === 'GET /api/ping')).toBe(true)
    expect(rows.some((row) => row.metricName === 'om.custom.orders')).toBe(true)
    await registration.dispose()
    expect(written.at(-1)?.buckets.every((row) => row.partial)).toBe(true)
    expect(hasPoolQueryObserver()).toBe(false)
    expect(hasRequestObserver()).toBe(false)
    expect(getApmRegistration()).toBeUndefined()
  })

  it('refuses to write when OM_APM_DATABASE_URL equals DATABASE_URL', async () => {
    const registration = registerApm('test', { env: { OM_APM_DATABASE_URL: 'postgres://u@db:5432/app', DATABASE_URL: 'postgres://other@db/app', OM_APM_STATS_LOG_MS: '600000' } })
    await registration.rotateAndFlush(false)
    expect(registration.flusher.counters().droppedRows).toBeGreaterThan(0)
  })
})

describe('collector tenant health', () => {
  const TENANT_A = '11111111-1111-4111-8111-111111111111'
  const TENANT_B = '22222222-2222-4222-8222-222222222222'
  const TENANT_C = '33333333-3333-4333-8333-333333333333'

  async function observe(
    collector: ReturnType<typeof createApmCollector>,
    status: number,
    tenantId: string | null | undefined,
  ): Promise<void> {
    await runInOwnedRequestScope(async () => {
      const handle = collector.requestObserver.startRequest()
      handle?.finish('GET', '/api/items', status, tenantId)
    })
  }

  const gauge = (rows: BucketRow[], name: string) => findRow(rows, (row) => row.signalType === 'apm' && row.metricName === name)?.sum
  const tenantRows = (rows: BucketRow[]) => rows.filter((row) => row.signalType === 'tenant')

  it('reads the switch: default on, off disables, unknown stays on and is flagged', () => {
    expect(resolveApmConfig({}).tenantHealth).toBe(true)
    expect(resolveApmConfig({}).maxTenants).toBe(1_000)
    expect(resolveApmConfig({ OM_APM_TENANT_HEALTH: 'off' }).tenantHealth).toBe(false)
    expect(resolveApmConfig({ OM_APM_TENANT_HEALTH: 'false' }).tenantHealth).toBe(false)
    expect(resolveApmConfig({ OM_APM_TENANT_HEALTH: 'on' }).tenantHealth).toBe(true)
    expect(resolveApmConfig({ OM_APM_MAX_TENANTS: '400' }).maxTenants).toBe(400)
    expect(resolveTenantHealthFlag('maybe')).toEqual({ enabled: true, invalid: true })
    expect(resolveTenantHealthFlag(undefined)).toEqual({ enabled: true, invalid: false })
    expect(resolveTenantHealthFlag('0')).toEqual({ enabled: false, invalid: false })
  })

  it('records one series per tenant with errors and conflicts only when present', async () => {
    const collector = createApmCollector(config(), { epochNow: () => 120_500 })
    await observe(collector, 200, TENANT_A)
    await observe(collector, 503, TENANT_A)
    await observe(collector, 409, TENANT_A)
    await observe(collector, 200, TENANT_B)
    expect(collector.stats()).toMatchObject({ tenants: 2, tenantOverflowHits: 0, requestsWithoutTenant: 0 })
    const result = collector.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    const rows = tenantRows(result.buckets)
    expect(findRow(rows, (row) => row.metricName === 'tenant.http.duration' && row.targetKey === TENANT_A))
      .toMatchObject({ variant: 'wall_ms', count: 3, bucketTs: 120_000 })
    expect(findRow(rows, (row) => row.metricName === 'tenant.http.db_time' && row.targetKey === TENANT_A))
      .toMatchObject({ variant: 'union_ms', count: 3 })
    expect(findRow(rows, (row) => row.metricName === 'tenant.http.errors' && row.targetKey === TENANT_A)).toMatchObject({ variant: '5xx', count: 1 })
    expect(findRow(rows, (row) => row.metricName === 'tenant.http.conflicts' && row.targetKey === TENANT_A)).toMatchObject({ variant: '409', count: 1 })
    expect(rows.filter((row) => row.targetKey === TENANT_B).map((row) => row.metricName).sort())
      .toEqual(['tenant.http.db_time', 'tenant.http.duration'])
    expect(rows).toHaveLength(6)
    expect(gauge(result.buckets, 'apm_tenants_tracked')).toBe(2)
    expect(gauge(result.buckets, 'apm_tenant_overflow_hits')).toBe(0)
    const tenantBytes = rows.reduce((total, row) => total + 320 + (row.metricName.length + row.targetKey.length + row.variant.length) * 2, 0)
    const withoutTenants = createApmCollector(config({ tenantHealth: false }), { epochNow: () => 120_500 })
    for (const [status, tenant] of [[200, TENANT_A], [503, TENANT_A], [409, TENANT_A], [200, TENANT_B]] as const) await observe(withoutTenants, status, tenant)
    const baseline = withoutTenants.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    const tenantGaugeBytes = 3 * 320 + ['apm_tenants_tracked', 'apm_tenant_overflow_hits', 'apm_requests_without_tenant']
      .reduce((total, name) => total + (name.length + 'gauge'.length) * 2, 0)
    expect(result.bytes - baseline.bytes).toBe(tenantBytes + tenantGaugeBytes)
  })

  it('folds tenants above the cap into __other__ and counts the overflow', async () => {
    const collector = createApmCollector(config({ maxTenants: 2 }), { epochNow: () => 120_500 })
    for (const tenant of [TENANT_A, TENANT_B, TENANT_C, TENANT_C]) await observe(collector, 200, tenant)
    expect(collector.stats()).toMatchObject({ tenants: 2, tenantOverflowHits: 2 })
    const result = collector.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    expect(findRow(result.buckets, (row) => row.metricName === 'tenant.http.duration' && row.targetKey === APM_OVERFLOW_KEY)?.count).toBe(2)
    expect(tenantRows(result.buckets).some((row) => row.targetKey === TENANT_C)).toBe(false)
    expect(gauge(result.buckets, 'apm_tenant_overflow_hits')).toBe(2)
    expect(gauge(result.buckets, 'apm_tenants_tracked')).toBe(2)
  })

  it('keeps requests without a tenant out of the series and counts them', async () => {
    const collector = createApmCollector(config(), { epochNow: () => 120_500 })
    await observe(collector, 401, null)
    await observe(collector, 200, undefined)
    await observe(collector, 200, TENANT_A)
    const result = collector.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    expect(tenantRows(result.buckets).map((row) => row.targetKey)).toEqual([TENANT_A, TENANT_A])
    expect(gauge(result.buckets, 'apm_requests_without_tenant')).toBe(2)
    expect(findRow(result.buckets, (row) => row.metricName === 'http.server.duration')?.count).toBe(3)
  })

  it('resets the tenant aggregate when the window rotates', async () => {
    const collector = createApmCollector(config(), { epochNow: () => 120_500 })
    await observe(collector, 200, TENANT_A)
    const estimateBefore = collector.stats().windowBytes
    collector.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    expect(collector.stats()).toMatchObject({ tenants: 0, tenantOverflowHits: 0, requestsWithoutTenant: 0 })
    expect(collector.stats().windowBytes).toBeLessThan(estimateBefore)
    const next = collector.rotate(240_100, false, ZERO_COMPLETENESS, 0)
    expect(tenantRows(next.buckets)).toHaveLength(0)
    expect(gauge(next.buckets, 'apm_tenants_tracked')).toBe(0)
  })

  it('emits no tenant rows or gauges when switched off', async () => {
    const collector = createApmCollector(config({ tenantHealth: false }), { epochNow: () => 120_500 })
    await observe(collector, 200, TENANT_A)
    await observe(collector, 200, null)
    const result = collector.rotate(180_100, false, ZERO_COMPLETENESS, 0)
    expect(tenantRows(result.buckets)).toHaveLength(0)
    expect(result.buckets.some((row) => row.metricName.startsWith('apm_tenant') || row.metricName === 'apm_requests_without_tenant')).toBe(false)
    expect(collector.stats().requestsWithoutTenant).toBe(0)
  })

  it('passes the tenant through the shared request seam', async () => {
    const written: ApmBatch[] = []
    const registration = registerApm('test', { env: { OM_APM_STATS_LOG_MS: '600000' }, sink: { write: async (value) => { written.push(value) }, close: async () => {} } })
    await runInOwnedRequestScope(async () => {
      finishObservedRequest(startObservedRequest(), 'GET', '/api/ping', 200, TENANT_A)
    })
    await runInOwnedRequestScope(async () => {
      finishObservedRequest(startObservedRequest(), 'GET', '/api/ping', 200)
    })
    await registration.rotateAndFlush(false)
    await registration.dispose()
    const rows = written.flatMap((value) => value.buckets)
    expect(findRow(rows, (row) => row.signalType === 'tenant' && row.metricName === 'tenant.http.duration')).toMatchObject({ targetKey: TENANT_A, count: 1 })
    expect(gauge(rows, 'apm_requests_without_tenant')).toBe(1)
  })
})

describe('tenant health aggregate', () => {
  it('folds tenants above the cap into __other__ and ignores missing tenants', () => {
    const aggregate = createTenantHealthAggregate(2)
    for (const tenant of ['a', 'b', 'c', 'd', null]) aggregate.record(tenant, 10, 2, tenant === 'a' ? 500 : 200, 3)
    expect(aggregate.size()).toBe(3)
    expect(aggregate.overflowHits()).toBe(2)
    expect(aggregate.approxBytes()).toBeGreaterThan(0)
    expect(TENANT_OVERFLOW_KEY).toBe('__other__')
  })
})
