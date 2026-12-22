import { EventEmitter } from 'node:events'
import {
  collectTelemetryMetrics,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '@open-mercato/shared/lib/telemetry/runtime'

const mockConfigureDatabasePool = jest.fn(() => ({
  ready: jest.fn(async () => undefined),
  dispose: jest.fn(),
}))

jest.mock('pg', () => ({
  Pool: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  resolveDatabaseConnectionUrl: jest.fn((_purpose: string, url: string) => url),
  configureDatabasePool: (...args: unknown[]) => mockConfigureDatabasePool(...args),
  databaseStorageMode: jest.fn(() => 'provision'),
}))

import { Pool } from 'pg'
import { resolveDatabaseConnectionUrl } from '@open-mercato/shared/lib/db/runtime'
import { createDefaultVectorStoreHostContext } from '../vector/provider/runtime'
import { createDeferredPgVectorDriver, createPgVectorDriver } from '../vector/drivers/pgvector'
import {
  DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
  DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
  DEFAULT_PGVECTOR_POOL_MAX,
  createPgVectorPool,
  resolvePgVectorPoolConfig,
} from '../vector/drivers/pgvector/pool'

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

describe('pgvector secondary pool configuration', () => {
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

  it('allows the tenant database runtime to register after provider bootstrap', async () => {
    const driver = await createDefaultVectorStoreHostContext().createPgVectorHostDriver!({ connectionString: 'postgres://raw/vector' })
    expect(Pool).not.toHaveBeenCalled()
    expect(mockConfigureDatabasePool).not.toHaveBeenCalled()
    await driver.close?.()
    await expect(driver.ensureReady()).rejects.toThrow('closed')
    expect(Pool).not.toHaveBeenCalled()
  })

  it('configures a single pool on first use and closes it once', async () => {
    const pool = {
      connect: jest.fn(),
      query: jest.fn(async () => ({ rows: [{ atttypmod: 1536 }] })),
      end: jest.fn(async () => undefined),
    }
    jest.mocked(Pool).mockImplementationOnce(() => pool as unknown as Pool)
    const driver = createDeferredPgVectorDriver({ connectionString: 'postgres://raw/vector' })
    expect(mockConfigureDatabasePool).not.toHaveBeenCalled()
    await Promise.all([driver.getTableDimension?.(), driver.getTableDimension?.()])
    expect(mockConfigureDatabasePool).toHaveBeenCalledTimes(1)
    expect(Pool).toHaveBeenCalledTimes(1)
    await driver.close()
    await driver.close()
    expect(pool.end).toHaveBeenCalledTimes(1)
  })

  it('uses bounded defaults when env vars are unset', () => {
    expect(resolvePgVectorPoolConfig({} as NodeJS.ProcessEnv)).toEqual({
      max: DEFAULT_PGVECTOR_POOL_MAX,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
  })

  it('respects valid positive integer env overrides and ignores invalid values', () => {
    expect(
      resolvePgVectorPoolConfig({
        OM_SEARCH_VECTOR_DB_POOL_MAX: '8',
        OM_SEARCH_VECTOR_DB_POOL_CONNECT_TIMEOUT_MS: '12000',
        OM_SEARCH_VECTOR_DB_POOL_IDLE_TIMEOUT_MS: '60000',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      max: 8,
      connectionTimeoutMillis: 12_000,
      idleTimeoutMillis: 60_000,
    })

    expect(
      resolvePgVectorPoolConfig({
        OM_SEARCH_VECTOR_DB_POOL_MAX: '0',
        OM_SEARCH_VECTOR_DB_POOL_CONNECT_TIMEOUT_MS: '-5',
        OM_SEARCH_VECTOR_DB_POOL_IDLE_TIMEOUT_MS: 'not-a-number',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      max: DEFAULT_PGVECTOR_POOL_MAX,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
  })

  it('constructs a bounded pool with error listeners that swallow idle and client socket errors', () => {
    const mockPool = Object.assign(new EventEmitter(), {
      connect: jest.fn(),
      query: jest.fn(),
      end: jest.fn(),
    })
    jest.mocked(Pool).mockImplementationOnce(() => mockPool as unknown as Pool)
    jest.mocked(resolveDatabaseConnectionUrl).mockReturnValueOnce('postgres://runtime/vector')

    const pool = createPgVectorPool('postgres://raw/vector', {
      OM_SEARCH_VECTOR_DB_POOL_MAX: '3',
      OM_DB_DEFAULT_TIMEZONE: 'Europe/Warsaw',
    } as NodeJS.ProcessEnv)

    expect(pool).toBe(mockPool)
    expect(Pool).toHaveBeenCalledWith({
      connectionString: 'postgres://runtime/vector',
      options: '-c TimeZone=Europe/Warsaw',
      max: 3,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
    expect(mockPool.listenerCount('error')).toBe(1)
    expect(() => mockPool.emit('error', new Error('idle socket closed'))).not.toThrow()

    const mockClient = new EventEmitter()
    mockPool.emit('connect', mockClient)
    expect(mockClient.listenerCount('error')).toBe(1)
    expect(() => mockClient.emit('error', new Error('client socket closed'))).not.toThrow()
  })

  it('reports om.db.pool.* saturation metrics under pool=search.pgvector and removes ended pools', async () => {
    const points = registerMetricRecorder()
    const client = { query: jest.fn(), release: jest.fn() }
    const originalConnect = jest.fn(async () => client)
    const mockPool = Object.assign(new EventEmitter(), {
      totalCount: 4,
      idleCount: 1,
      waitingCount: 2,
      options: { max: 4 },
      ended: false,
      connect: originalConnect,
      query: jest.fn(),
      end: jest.fn(async () => {
        mockPool.ended = true
      }),
    })
    jest.mocked(Pool).mockImplementationOnce(() => mockPool as unknown as Pool)

    const pool = createPgVectorPool('postgres://raw/vector')
    expect(pool.connect).not.toBe(originalConnect)

    await pool.connect()
    collectTelemetryMetrics()

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toEqual([
      expect.objectContaining({
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        labels: { pool: 'search.pgvector' },
        unit: 's',
      }),
    ])
    expect(points.filter((point) => point.kind === 'gauge')).toEqual([
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'search.pgvector', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 3, labels: { pool: 'search.pgvector', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 2, labels: { pool: 'search.pgvector' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 4, labels: { pool: 'search.pgvector' }, unit: '{connection}' },
    ])

    points.length = 0
    await pool.end()
    collectTelemetryMetrics()
    expect(points).toEqual([])
    expect(pool.connect).toBe(originalConnect)
  })

  it('installs the telemetry wrapper before configureDatabasePool and disposes on driver.close', async () => {
    const points = registerMetricRecorder()
    const originalConnect = jest.fn(async () => ({ query: jest.fn(), release: jest.fn() }))
    const mockPool = Object.assign(new EventEmitter(), {
      totalCount: 2,
      idleCount: 1,
      waitingCount: 0,
      options: { max: 4 },
      ended: false,
      connect: originalConnect,
      query: jest.fn(),
      end: jest.fn(async () => undefined),
    })
    jest.mocked(Pool).mockImplementationOnce(() => mockPool as unknown as Pool)

    let wrappedBeforeConfigure = false
    mockConfigureDatabasePool.mockImplementationOnce((pool: unknown) => {
      wrappedBeforeConfigure = (pool as { connect?: unknown }).connect !== originalConnect
      return { ready: jest.fn(async () => undefined), dispose: jest.fn() }
    })

    const driver = createPgVectorDriver({ connectionString: 'postgres://raw/vector' })
    expect(wrappedBeforeConfigure).toBe(true)

    await driver.close()
    points.length = 0
    collectTelemetryMetrics()
    expect(points).toEqual([])
    expect(mockPool.connect).toBe(originalConnect)
  })

  it('does not wrap pool.connect when telemetry is off', () => {
    const originalConnect = jest.fn(async () => ({ query: jest.fn(), release: jest.fn() }))
    const mockPool = Object.assign(new EventEmitter(), {
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      options: { max: 4 },
      connect: originalConnect,
      query: jest.fn(),
      end: jest.fn(),
    })
    jest.mocked(Pool).mockImplementationOnce(() => mockPool as unknown as Pool)

    const pool = createPgVectorPool('postgres://raw/vector')
    expect(pool.connect).toBe(originalConnect)
  })
})
