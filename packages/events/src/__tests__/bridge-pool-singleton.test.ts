import { EventEmitter } from 'node:events'

const BRIDGE_STATE_KEY = Symbol.for('@open-mercato/events.bridgeState')
const POOL_INSTRUMENTATION_KEY = Symbol.for('@open-mercato/shared.primaryPoolInstrumentation')

function clearPoolInstrumentationGlobal() {
  const globalStore = globalThis as unknown as Record<
    symbol,
    { entries?: Map<unknown, { dispose(): void }> } | undefined
  >
  const store = globalStore[POOL_INSTRUMENTATION_KEY]
  if (store?.entries instanceof Map) {
    for (const entry of Array.from(store.entries.values())) {
      entry.dispose()
    }
  }
  delete globalStore[POOL_INSTRUMENTATION_KEY]
}

describe('cross-process event bridge globalThis singleton pool and listener', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  const originalBackend = process.env.TELEMETRY_BACKEND
  const globalStore = globalThis as unknown as Record<symbol, unknown>

  const createdPools: Array<{
    options: Record<string, unknown>
    originalConnect: jest.Mock
    pool: EventEmitter & {
      connect: jest.Mock
      query: jest.Mock
      end: jest.Mock
      totalCount: number
      idleCount: number
      waitingCount: number
      options: Record<string, unknown>
      ended: boolean
    }
  }> = []
  const createdClients: Array<{
    options: Record<string, unknown>
    client: EventEmitter & { connect: jest.Mock; query: jest.Mock; end: jest.Mock }
  }> = []
  const warnMock = jest.fn()

  beforeEach(() => {
    jest.resetModules()
    clearPoolInstrumentationGlobal()
    delete globalStore[BRIDGE_STATE_KEY]
    delete process.env.TELEMETRY_BACKEND
    createdPools.length = 0
    createdClients.length = 0
    warnMock.mockClear()
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/mercato'

    jest.doMock('pg', () => ({
      Pool: jest.fn((options: Record<string, unknown>) => {
        const originalConnect = jest.fn(async () => ({ query: jest.fn(), release: jest.fn() }))
        const pool = Object.assign(new EventEmitter(), {
          connect: originalConnect,
          query: jest.fn(async () => undefined),
          end: jest.fn(async () => {
            pool.ended = true
          }),
          totalCount: 2,
          idleCount: 1,
          waitingCount: 1,
          options,
          ended: false,
        })
        createdPools.push({ options, originalConnect, pool })
        return pool
      }),
      Client: jest.fn((options: Record<string, unknown>) => {
        const client = Object.assign(new EventEmitter(), {
          connect: jest.fn(async () => undefined),
          query: jest.fn(async () => undefined),
          end: jest.fn(async () => undefined),
        })
        createdClients.push({ options, client })
        return client
      }),
    }))

    jest.doMock('@open-mercato/shared/lib/db/ssl', () => ({
      getSslConfig: jest.fn(() => null),
    }))

    jest.doMock('@open-mercato/shared/lib/logger', () => ({
      createLogger: jest.fn(() => ({
        error: jest.fn(),
        warn: (...args: unknown[]) => warnMock(...args),
        info: jest.fn(),
        debug: jest.fn(),
        child: jest.fn(),
      })),
    }))
  })

  afterEach(async () => {
    const { resetEventTransportRuntimeForTests } = await import('../transport/runtime')
    await resetEventTransportRuntimeForTests()
    clearPoolInstrumentationGlobal()
    delete globalStore[BRIDGE_STATE_KEY]
    const {
      resetTelemetryMetricCollectors,
      resetTelemetryRuntime,
    } = await import('@open-mercato/shared/lib/telemetry/runtime')
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
    jest.dontMock('pg')
    jest.dontMock('@open-mercato/shared/lib/db/ssl')
    jest.dontMock('@open-mercato/shared/lib/logger')
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
    if (originalBackend === undefined) delete process.env.TELEMETRY_BACKEND
    else process.env.TELEMETRY_BACKEND = originalBackend
  })

  it('shares a single bounded publisher pool across duplicated module loads and swallows pool/client errors', async () => {
    const firstBridge = await import('../bridge')
    await firstBridge.publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    jest.resetModules()

    const secondBridge = await import('../bridge')
    await secondBridge.publishCrossProcessEvent('example.todo.updated', { id: 'todo-2' }, { tenantId: 'tenant-1' })

    expect(createdPools).toHaveLength(1)
    expect(createdPools[0].options).toEqual({
      connectionString: 'postgres://postgres:postgres@localhost:5432/mercato',
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    })
    expect(createdPools[0].pool.query).toHaveBeenCalledTimes(2)

    const { pool } = createdPools[0]
    expect(() => pool.emit('error', new Error('idle connection terminated'))).not.toThrow()
    const client = new EventEmitter()
    pool.emit('connect', client)
    expect(client.listenerCount('error')).toBe(1)
    expect(() => client.emit('error', new Error('client connection terminated'))).not.toThrow()
    expect(warnMock).toHaveBeenCalledTimes(2)
  })

  it('shares a single listener client across duplicated module loads and closes it after the last unsubscribe', async () => {
    const firstBridge = await import('../bridge')
    const firstListener = jest.fn()
    const unsubscribeFirst = firstBridge.registerCrossProcessEventListener(firstListener)
    await new Promise((resolve) => setImmediate(resolve))

    jest.resetModules()

    const secondBridge = await import('../bridge')
    const secondListener = jest.fn()
    const unsubscribeSecond = secondBridge.registerCrossProcessEventListener(secondListener)
    await new Promise((resolve) => setImmediate(resolve))

    expect(createdClients).toHaveLength(1)
    expect(createdClients[0].options).toEqual({
      connectionString: 'postgres://postgres:postgres@localhost:5432/mercato',
      connectionTimeoutMillis: 5_000,
    })

    createdClients[0].client.emit('notification', {
      channel: 'om_event_bridge',
      payload: JSON.stringify({ event: 'example.todo.updated', payload: { id: 'todo-1' }, originPid: 999999 }),
    })
    await new Promise((resolve) => setImmediate(resolve))

    expect(firstListener).toHaveBeenCalledTimes(1)
    expect(secondListener).toHaveBeenCalledTimes(1)

    unsubscribeFirst()
    await new Promise((resolve) => setImmediate(resolve))
    expect(createdClients[0].client.end).not.toHaveBeenCalled()

    unsubscribeSecond()
    await new Promise((resolve) => setImmediate(resolve))
    expect(createdClients[0].client.end).toHaveBeenCalledTimes(1)
  })

  it('reports om.db.pool.* saturation metrics under pool=events.publisher, wraps before configureDatabaseTransport, and prunes ended pools', async () => {
    const telemetry = await import('@open-mercato/shared/lib/telemetry/runtime')
    const points: Array<{ kind: string; name: string; value: number; labels?: Record<string, unknown>; unit?: string }> = []
    telemetry.registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordMetric: (point) => points.push(point),
      recordHttpDuration: () => {},
      reportError: () => {},
      shutdown: async () => {},
    })

    const dbRuntime = await import('@open-mercato/shared/lib/db/runtime')
    let wrappedBeforeConfigure = false
    const configureSpy = jest.spyOn(dbRuntime, 'configureDatabaseTransport').mockImplementation((pool) => {
      wrappedBeforeConfigure = (pool as { connect?: unknown }).connect !== createdPools[0]?.originalConnect
      return { ready: jest.fn(async () => undefined), dispose: jest.fn() }
    })

    const bridge = await import('../bridge')
    await bridge.publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    expect(configureSpy).toHaveBeenCalledTimes(1)
    expect(wrappedBeforeConfigure).toBe(true)

    const { pool, originalConnect } = createdPools[0]
    expect(pool.connect).not.toBe(originalConnect)
    await pool.connect()
    telemetry.collectTelemetryMetrics()

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toEqual([
      expect.objectContaining({
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        labels: { pool: 'events.publisher' },
        unit: 's',
      }),
    ])
    expect(points.filter((point) => point.kind === 'gauge')).toEqual([
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'events.publisher', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'events.publisher', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 1, labels: { pool: 'events.publisher' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 2, labels: { pool: 'events.publisher' }, unit: '{connection}' },
    ])

    points.length = 0
    await pool.end()
    telemetry.collectTelemetryMetrics()
    expect(points).toEqual([])
    expect(pool.connect).toBe(originalConnect)
    configureSpy.mockRestore()
  })

  it('does not wrap publisher pool.connect when telemetry is off', async () => {
    const bridge = await import('../bridge')
    await bridge.publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    expect(createdPools).toHaveLength(1)
    expect(createdPools[0].pool.connect).toBe(createdPools[0].originalConnect)
  })
})
