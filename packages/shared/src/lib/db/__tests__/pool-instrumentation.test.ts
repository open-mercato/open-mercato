import { EventEmitter } from 'node:events'
import {
  collectTelemetryMetrics,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '../../telemetry/runtime'
import {
  disposeDatabasePoolInstrumentation,
  instrumentDatabasePool,
  type DatabasePoolLike,
} from '../pool-instrumentation'

const GLOBAL_POOL_INSTRUMENTATION_KEY = Symbol.for(
  '@open-mercato/shared.primaryPoolInstrumentation',
)

function clearPoolInstrumentationGlobal() {
  const globalStore = globalThis as unknown as Record<
    symbol,
    { entries?: Map<unknown, { dispose(): void }> } | undefined
  >
  const store = globalStore[GLOBAL_POOL_INSTRUMENTATION_KEY]
  if (store?.entries instanceof Map) {
    for (const entry of Array.from(store.entries.values())) {
      entry.dispose()
    }
  }
  delete globalStore[GLOBAL_POOL_INSTRUMENTATION_KEY]
}

function registerMetricRecorder(): TelemetryMetricPoint[] {
  const points: TelemetryMetricPoint[] = []
  registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordMetric: (point) => points.push(point),
    recordHttpDuration: () => {},
    reportError: () => {},
    shutdown: async () => {},
  })
  return points
}

describe('instrumentDatabasePool', () => {
  const originalBackend = process.env.TELEMETRY_BACKEND

  beforeEach(() => {
    clearPoolInstrumentationGlobal()
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
    delete process.env.TELEMETRY_BACKEND
  })

  afterEach(() => {
    clearPoolInstrumentationGlobal()
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
    if (originalBackend === undefined) delete process.env.TELEMETRY_BACKEND
    else process.env.TELEMETRY_BACKEND = originalBackend
  })

  it('rejects empty or whitespace-only pool names', () => {
    const pool = { totalCount: 0, idleCount: 0, waitingCount: 0 }
    expect(() => instrumentDatabasePool(pool, '')).toThrow(/non-empty pool name/i)
    expect(() => instrumentDatabasePool(pool, '   ')).toThrow(/non-empty pool name/i)
  })

  it('does not wrap pool.connect when telemetry is off', async () => {
    const client = { id: 'raw-client' }
    const originalConnect = jest.fn(() => Promise.resolve(client))
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 2,
      idleCount: 1,
      waitingCount: 0,
      options: { max: 4 },
      connect: originalConnect,
    })

    const dispose = instrumentDatabasePool(pool, 'search.pgvector')

    expect(pool.connect).toBe(originalConnect)
    await expect(pool.connect()).resolves.toBe(client)
    expect(originalConnect).toHaveBeenCalledTimes(1)

    dispose()
    expect(pool.connect).toBe(originalConnect)
  })

  it('wraps pool.connect early when TELEMETRY_BACKEND is enabled and records wait_time once runtime starts', async () => {
    process.env.TELEMETRY_BACKEND = 'otlp'
    const client = { id: 'client' }
    const originalConnect = jest.fn(() => Promise.resolve(client))
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 3,
      idleCount: 1,
      waitingCount: 2,
      options: { max: 4 },
      connect: originalConnect,
    })
    const now = jest.fn(() => 0)
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(350)

    const dispose = instrumentDatabasePool(pool, 'search.pgvector', now)
    expect(pool.connect).not.toBe(originalConnect)

    // Before runtime registers, connect delegates directly without calling now().
    await expect(pool.connect()).resolves.toBe(client)
    expect(now).not.toHaveBeenCalled()

    const points = registerMetricRecorder()
    await expect(pool.connect()).resolves.toBe(client)
    expect(now).toHaveBeenCalledTimes(2)
    expect(points).toEqual([
      {
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        value: 0.25,
        labels: { pool: 'search.pgvector' },
        unit: 's',
      },
    ])

    dispose()
    expect(pool.connect).toBe(originalConnect)
  })

  it('reports separate series per pool name and removes ended or disposed pools independently', async () => {
    const points = registerMetricRecorder()
    const primaryConnect = jest.fn(() => Promise.resolve({ id: 'primary' }))
    const vectorConnect = jest.fn(() => Promise.resolve({ id: 'vector' }))
    const primaryPool = Object.assign(new EventEmitter(), {
      totalCount: 10,
      idleCount: 4,
      waitingCount: 1,
      options: { max: 20 },
      ended: false,
      connect: primaryConnect,
    })
    const vectorPool = Object.assign(new EventEmitter(), {
      totalCount: 4,
      idleCount: 1,
      waitingCount: 3,
      options: { max: 4 },
      ended: false,
      connect: vectorConnect,
    })

    const primaryTimes = [10, 60]
    const vectorTimes = [100, 400]
    const disposePrimary = instrumentDatabasePool(primaryPool, 'primary', () => primaryTimes.shift() ?? 60)
    instrumentDatabasePool(vectorPool, 'search.pgvector', () => vectorTimes.shift() ?? 400)

    await primaryPool.connect()
    await vectorPool.connect()
    collectTelemetryMetrics()

    expect(points).toEqual([
      { kind: 'histogram', name: 'om.db.pool.wait_time', value: 0.05, labels: { pool: 'primary' }, unit: 's' },
      { kind: 'histogram', name: 'om.db.pool.wait_time', value: 0.3, labels: { pool: 'search.pgvector' }, unit: 's' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 4, labels: { pool: 'primary', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 6, labels: { pool: 'primary', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 1, labels: { pool: 'primary' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 20, labels: { pool: 'primary' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'search.pgvector', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 3, labels: { pool: 'search.pgvector', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 3, labels: { pool: 'search.pgvector' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 4, labels: { pool: 'search.pgvector' }, unit: '{connection}' },
    ])

    // Ending vectorPool prunes only search.pgvector and restores its connect method.
    points.length = 0
    vectorPool.ended = true
    collectTelemetryMetrics()

    expect(vectorPool.connect).toBe(vectorConnect)
    expect(points.map((point) => point.labels?.pool)).toEqual(['primary', 'primary', 'primary', 'primary'])

    // Disposing primaryPool via helper also removes it and unregisters the collector.
    points.length = 0
    disposeDatabasePoolInstrumentation(primaryPool)
    expect(primaryPool.connect).toBe(primaryConnect)
    collectTelemetryMetrics()
    expect(points).toEqual([])

    disposePrimary()
  })

  it('handles pools with missing optional counts or connect method safely', () => {
    const points = registerMetricRecorder()
    const minimalPool: DatabasePoolLike = { options: { max: 2 } }
    const dispose = instrumentDatabasePool(minimalPool, 'events.publisher')

    collectTelemetryMetrics()
    expect(points).toEqual([
      { kind: 'gauge', name: 'om.db.pool.connections', value: 0, labels: { pool: 'events.publisher', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 0, labels: { pool: 'events.publisher', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 0, labels: { pool: 'events.publisher' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 2, labels: { pool: 'events.publisher' }, unit: '{connection}' },
    ])

    dispose()
  })
})
