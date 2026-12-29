import { EventEmitter } from 'node:events'
import {
  collectTelemetryMetrics,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '@open-mercato/shared/lib/telemetry/runtime'

jest.mock('pg', () => ({
  Pool: jest.fn(),
}))

import { Pool } from 'pg'
import {
  createEnterpriseKeyStorePool,
  type PgPoolLike,
} from '../lib/pool'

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

function createMockPgPool(config: { max?: number } = {}) {
  const client = Object.assign(new EventEmitter(), {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    release: jest.fn(),
  })
  const originalConnect = jest.fn(async () => client)
  const pool = Object.assign(new EventEmitter(), {
    totalCount: 3,
    idleCount: 1,
    waitingCount: 2,
    options: { max: config.max ?? 3 },
    ended: false,
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: originalConnect,
    end: jest.fn(async () => {
      pool.ended = true
    }),
  })
  return { pool, originalConnect, client }
}

describe('createEnterpriseKeyStorePool saturation telemetry', () => {
  const originalBackend = process.env.TELEMETRY_BACKEND

  beforeEach(() => {
    jest.clearAllMocks()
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

  it('instruments owned pools under pool=enterprise.kms and removes them on close', async () => {
    const points = registerMetricRecorder()
    const { pool, originalConnect } = createMockPgPool({ max: 3 })
    jest.mocked(Pool).mockImplementationOnce(() => pool as unknown as Pool)

    const handle = createEnterpriseKeyStorePool({
      connectionString: 'postgres://localhost:5432/mercato',
      max: 3,
    })

    expect(pool.connect).not.toBe(originalConnect)
    await handle.withTransaction(async () => 'ok')
    collectTelemetryMetrics()

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toEqual([
      expect.objectContaining({
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        labels: { pool: 'enterprise.kms' },
        unit: 's',
      }),
    ])
    expect(points.filter((point) => point.kind === 'gauge')).toEqual([
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'enterprise.kms', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 2, labels: { pool: 'enterprise.kms', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 2, labels: { pool: 'enterprise.kms' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 3, labels: { pool: 'enterprise.kms' }, unit: '{connection}' },
    ])

    points.length = 0
    await handle.close()
    expect(pool.connect).toBe(originalConnect)
    collectTelemetryMetrics()
    expect(points).toEqual([])
  })

  it('prunes an ended owned pool during collection even before close() runs', async () => {
    const points = registerMetricRecorder()
    const { pool, originalConnect } = createMockPgPool({ max: 3 })
    jest.mocked(Pool).mockImplementationOnce(() => pool as unknown as Pool)

    createEnterpriseKeyStorePool({
      connectionString: 'postgres://localhost:5432/mercato',
      max: 3,
    })

    pool.ended = true
    collectTelemetryMetrics()
    expect(points).toEqual([])
    expect(pool.connect).toBe(originalConnect)
  })

  it('does not instrument a caller-provided pool', async () => {
    const points = registerMetricRecorder()
    const { pool, originalConnect } = createMockPgPool({ max: 3 })

    const handle = createEnterpriseKeyStorePool({
      pool: pool as unknown as PgPoolLike,
    })

    expect(pool.connect).toBe(originalConnect)
    await handle.withTransaction(async () => 'ok')
    collectTelemetryMetrics()
    expect(points).toEqual([])

    await handle.close()
    expect(pool.end).not.toHaveBeenCalled()
  })

  it('does not wrap owned pool.connect when telemetry is off', async () => {
    const { pool, originalConnect } = createMockPgPool({ max: 3 })
    jest.mocked(Pool).mockImplementationOnce(() => pool as unknown as Pool)

    const handle = createEnterpriseKeyStorePool({
      connectionString: 'postgres://localhost:5432/mercato',
      max: 3,
    })

    expect(pool.connect).toBe(originalConnect)
    await handle.close()
    expect(pool.connect).toBe(originalConnect)
  })
})
