import type { TelemetryMetricPoint } from '../../telemetry/runtime'
import type { ObservablePool } from '../mikro'

describe('ORM entity registry', () => {
  const GLOBAL_ENTITIES_KEY = '__openMercatoOrmEntities__'
  const originalEntities = (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY]

  afterEach(() => {
    jest.resetModules()
    if (typeof originalEntities === 'undefined') {
      delete (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY]
      return
    }
    ;(globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY] = originalEntities
  })

  it('survives module reloads via global state', async () => {
    const entities = [{ name: 'TestEntity' }]

    const firstLoad = await import('../mikro')
    firstLoad.registerOrmEntities(entities)

    jest.resetModules()

    const secondLoad = await import('../mikro')
    expect(secondLoad.getOrmEntities()).toBe(entities)
  })
})

describe('attachPoolErrorHandlers', () => {
  it('swallows errors from idle pooled clients (pool-level emit)', async () => {
    const { EventEmitter } = await import('node:events')
    const { attachPoolErrorHandlers } = await import('../mikro')
    const pool = new EventEmitter()

    attachPoolErrorHandlers(pool as any)

    expect(() => pool.emit('error', new Error('terminating connection due to idle-in-transaction timeout'))).not.toThrow()
  })

  it('swallows errors from checked-out clients (client-level emit)', async () => {
    const { EventEmitter } = await import('node:events')
    const { attachPoolErrorHandlers } = await import('../mikro')
    const pool = new EventEmitter()
    const client = new EventEmitter()

    attachPoolErrorHandlers(pool as any)
    pool.emit('connect', client)

    expect(client.listenerCount('error')).toBe(1)
    expect(() => client.emit('error', new Error('terminating connection due to idle-in-transaction timeout'))).not.toThrow()
  })
})

describe('resolvePoolConfig', () => {
  const baseEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
    ({ ...extra }) as NodeJS.ProcessEnv

  it('applies pool size defaults when env is empty', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(baseEnv())
    expect(config.poolMin).toBe(2)
    expect(config.poolMax).toBe(20)
    expect(config.poolIdleTimeout).toBe(30000)
    expect(config.poolAcquireTimeout).toBe(6000)
  })

  it('reads pool sizes from env overrides', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(
      baseEnv({
        DB_POOL_MIN: '5',
        DB_POOL_MAX: '50',
        DB_POOL_IDLE_TIMEOUT: '45000',
        DB_POOL_ACQUIRE_TIMEOUT: '12000',
      }),
    )
    expect(config.poolMin).toBe(5)
    expect(config.poolMax).toBe(50)
    expect(config.poolIdleTimeout).toBe(45000)
    expect(config.poolAcquireTimeout).toBe(12000)
  })

  it('defaults idle_in_transaction to a finite 120s in production', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(baseEnv({ NODE_ENV: 'production' }))
    expect(config.idleInTransactionTimeoutMs).toBe(120_000)
  })

  it('defaults idle_in_transaction to a finite 120s in development', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(baseEnv({ NODE_ENV: 'development' }))
    expect(config.idleInTransactionTimeoutMs).toBe(120_000)
  })

  it('lets idle_in_transaction be overridden, including 0 to disable', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    expect(
      resolvePoolConfig(baseEnv({ DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '30000' }))
        .idleInTransactionTimeoutMs,
    ).toBe(30000)
    expect(
      resolvePoolConfig(
        baseEnv({ NODE_ENV: 'production', DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '0' }),
      ).idleInTransactionTimeoutMs,
    ).toBe(0)
  })

  it('keeps idle_session production-undefined / dev-600s default', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    expect(resolvePoolConfig(baseEnv({ NODE_ENV: 'production' })).idleSessionTimeoutMs).toBeUndefined()
    expect(resolvePoolConfig(baseEnv({ NODE_ENV: 'development' })).idleSessionTimeoutMs).toBe(600_000)
  })

  it('leaves statement/lock timeouts unset by default (no timeout)', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(baseEnv({ NODE_ENV: 'production' }))
    expect(config.statementTimeoutMs).toBeUndefined()
    expect(config.lockTimeoutMs).toBeUndefined()
  })

  it('passes through positive statement/lock timeouts when set', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    const config = resolvePoolConfig(
      baseEnv({ DB_STATEMENT_TIMEOUT_MS: '30000', DB_LOCK_TIMEOUT_MS: '5000' }),
    )
    expect(config.statementTimeoutMs).toBe(30000)
    expect(config.lockTimeoutMs).toBe(5000)
  })

  it('ignores non-positive or non-numeric statement/lock timeouts', async () => {
    const { resolvePoolConfig } = await import('../mikro')
    for (const value of ['0', '-1', 'abc', '']) {
      const config = resolvePoolConfig(
        baseEnv({ DB_STATEMENT_TIMEOUT_MS: value, DB_LOCK_TIMEOUT_MS: value }),
      )
      expect(config.statementTimeoutMs).toBeUndefined()
      expect(config.lockTimeoutMs).toBeUndefined()
    }
  })
})

describe('instrumentPrimaryPool', () => {
  const GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY = Symbol.for(
    '@open-mercato/shared.primaryPoolInstrumentation',
  )

  afterEach(async () => {
    const globalStore = globalThis as unknown as Record<
      symbol,
      { entries?: Map<unknown, { dispose(): void }> } | undefined
    >
    const instrumentationStore = globalStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY]
    if (instrumentationStore?.entries instanceof Map) {
      for (const entry of Array.from(instrumentationStore.entries.values())) {
        entry.dispose()
      }
    }
    delete globalStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY]

    const {
      resetTelemetryMetricCollectors,
      resetTelemetryRuntime,
    } = await import('../../telemetry/runtime')
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
  })

  async function registerMetricRecorder() {
    const { registerTelemetryRuntime } = await import('../../telemetry/runtime')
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

  it('collects exact pool state after telemetry initializes late', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const emitter = new EventEmitter()
    const originalConnect = () => Promise.resolve({ id: 'client' })
    const pool = Object.assign(emitter, {
      totalCount: 8,
      idleCount: 3,
      waitingCount: 4,
      options: { max: 20 },
      connect: originalConnect,
    }) as unknown as ObservablePool
    const dispose = instrumentPrimaryPool(pool)

    collectTelemetryMetrics()
    const points = await registerMetricRecorder()
    collectTelemetryMetrics()

    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 3,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 5,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 4,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 20,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    dispose()
    points.length = 0
    collectTelemetryMetrics()
    expect(points).toEqual([])
    expect(pool.connect).toBe(originalConnect)
  })

  it('preserves promise success and rejection while timing both outcomes', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const points = await registerMetricRecorder()
    const client = { id: 'client' }
    const failure = new Error('[internal] pool exhausted')
    const results: Array<Promise<unknown>> = [
      Promise.resolve(client),
      Promise.reject(failure),
    ]
    const originalConnect = jest.fn(() => results.shift() ?? Promise.resolve(client))
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 1,
      idleCount: 0,
      waitingCount: 0,
      options: { max: 20 },
      connect: originalConnect,
    }) as unknown as ObservablePool
    const times = [100, 350, 400, 900]
    const dispose = instrumentPrimaryPool(pool, () => times.shift() ?? 900)

    await expect(pool.connect()).resolves.toBe(client)
    await expect(pool.connect()).rejects.toBe(failure)

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time'))
      .toEqual([
        {
          kind: 'histogram',
          name: 'om.db.pool.wait_time',
          value: 0.25,
          labels: { pool: 'primary' },
          unit: 's',
        },
        {
          kind: 'histogram',
          name: 'om.db.pool.wait_time',
          value: 0.5,
          labels: { pool: 'primary' },
          unit: 's',
        },
      ])
    expect(originalConnect.mock.contexts).toEqual([pool, pool])

    dispose()
  })

  it('preserves callback arguments, receiver, and acquisition timing', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const points = await registerMetricRecorder()
    const client = { id: 'client' }
    const failure = new Error('[internal] callback acquisition failed')
    const release = jest.fn()
    let receivedThis: unknown
    let callCount = 0
    const originalConnect = function (
      this: unknown,
      callback: (
        err: Error | undefined,
        connectedClient: unknown,
        done: (releaseError?: unknown) => void,
      ) => void,
    ): void {
      receivedThis = this
      callCount += 1
      if (callCount === 1) {
        callback(undefined, client, release)
        return
      }
      callback(failure, undefined, release)
    }
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 1,
      idleCount: 0,
      waitingCount: 0,
      options: { max: 20 },
      connect: originalConnect,
    }) as unknown as ObservablePool
    const times = [1_000, 1_250, 1_500, 2_000]
    const dispose = instrumentPrimaryPool(pool, () => times.shift() ?? 2_000)

    await new Promise<void>((resolve, reject) => {
      pool.connect((err, connectedClient, done) => {
        try {
          expect(err).toBeUndefined()
          expect(connectedClient).toBe(client)
          expect(done).toBe(release)
          resolve()
        } catch (testError) {
          reject(testError)
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      pool.connect((err, connectedClient, done) => {
        try {
          expect(err).toBe(failure)
          expect(connectedClient).toBeUndefined()
          expect(done).toBe(release)
          resolve()
        } catch (testError) {
          reject(testError)
        }
      })
    })

    expect(receivedThis).toBe(pool)
    expect(points.filter((point) => point.name === 'om.db.pool.wait_time'))
      .toEqual([
        {
          kind: 'histogram',
          name: 'om.db.pool.wait_time',
          value: 0.25,
          labels: { pool: 'primary' },
          unit: 's',
        },
        {
          kind: 'histogram',
          name: 'om.db.pool.wait_time',
          value: 0.5,
          labels: { pool: 'primary' },
          unit: 's',
        },
      ])

    dispose()
  })

  it('replaces prior instrumentation without stacking wrappers or collectors', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()
    const client = { id: 'client' }
    const originalConnect = jest.fn(() => Promise.resolve(client))
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 2,
      idleCount: 1,
      waitingCount: 0,
      options: { max: 20 },
      connect: originalConnect,
    }) as unknown as ObservablePool
    const firstDispose = instrumentPrimaryPool(pool, () => 100)
    const firstInstrumentedConnect = pool.connect
    const secondDispose = instrumentPrimaryPool(pool, () => 250)
    const secondInstrumentedConnect = pool.connect

    expect(firstInstrumentedConnect).not.toBe(secondInstrumentedConnect)
    await expect(pool.connect()).resolves.toBe(client)
    collectTelemetryMetrics()

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time'))
      .toHaveLength(1)
    expect(points.filter((point) => point.name === 'om.db.pool.connections'))
      .toHaveLength(2)

    firstDispose()
    expect(pool.connect).toBe(secondInstrumentedConnect)
    secondDispose()
    expect(pool.connect).toBe(originalConnect)
  })

  it.each([false, true])('reports every metric failure and preserves pool acquisition (reporting throws: %s)', async (reportingThrows) => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { registerTelemetryRuntime } = await import('../../telemetry/runtime')
    const client = { id: 'client' }
    const failure = new Error('[internal] metric provider unavailable')
    const reportError = jest.fn(() => {
      if (reportingThrows) throw new Error('[internal] reporting sink failed')
    })
    const originalConnect = jest.fn((callback?: (error: Error | undefined, client: unknown, done: () => void) => void) => {
      if (callback) return callback(undefined, client, () => {})
      return Promise.resolve(client)
    })
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 1,
      idleCount: 0,
      waitingCount: 0,
      options: { max: 20 },
      connect: originalConnect,
    }) as unknown as ObservablePool
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordMetric: () => {
        throw failure
      },
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    const dispose = instrumentPrimaryPool(pool, () => 100)

    await expect(pool.connect()).resolves.toBe(client)
    await expect(pool.connect()).resolves.toBe(client)
    const callback = jest.fn()
    expect(() => pool.connect(callback)).not.toThrow()
    expect(callback).toHaveBeenCalledWith(undefined, client, expect.any(Function))
    expect(reportError).toHaveBeenCalledTimes(3)
    expect(reportError).toHaveBeenLastCalledWith(failure, {
      module: 'telemetry',
      code: 'telemetry.pool_wait_metric_failed',
    })

    dispose()
  })

  it('emits pool metrics only under the app namespace, never the semconv names owned by PgInstrumentation', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 4,
      idleCount: 1,
      waitingCount: 2,
      options: { max: 10 },
      connect: () => Promise.resolve({ id: 'client' }),
    }) as unknown as ObservablePool
    const dispose = instrumentPrimaryPool(pool, () => 0)

    await pool.connect()
    collectTelemetryMetrics()

    const signatures = new Set(points.map((point) => [
      point.kind,
      point.name,
      point.unit,
      Object.keys(point.labels ?? {}).sort().join(','),
    ].join(' ')))
    expect(signatures).toEqual(new Set([
      'histogram om.db.pool.wait_time s pool',
      'gauge om.db.pool.connections {connection} pool,state',
      'gauge om.db.pool.pending_requests {request} pool',
      'gauge om.db.pool.max {connection} pool',
    ]))
    expect(points.filter((point) => point.name.startsWith('db.client.'))).toEqual([])
    expect(new Set(points.map((point) => point.labels?.pool))).toEqual(new Set(['primary']))

    dispose()
  })

  it('aggregates gauges across multiple coexisting primary pools without disposing earlier pools', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()

    const originalConnectA = jest.fn(() => Promise.resolve({ id: 'client-a' }))
    const originalConnectB = jest.fn(() => Promise.resolve({ id: 'client-b' }))
    const poolA = Object.assign(new EventEmitter(), {
      totalCount: 20,
      idleCount: 1,
      waitingCount: 129,
      options: { max: 20 },
      connect: originalConnectA,
    }) as unknown as ObservablePool
    const poolB = Object.assign(new EventEmitter(), {
      totalCount: 3,
      idleCount: 2,
      waitingCount: 4,
      options: { max: 20 },
      connect: originalConnectB,
    }) as unknown as ObservablePool

    const disposeA = instrumentPrimaryPool(poolA)
    const wrappedConnectA = poolA.connect
    const disposeB = instrumentPrimaryPool(poolB)

    expect(poolA.connect).toBe(wrappedConnectA)
    expect(poolA.connect).not.toBe(originalConnectA)
    expect(poolB.connect).not.toBe(originalConnectB)

    collectTelemetryMetrics()

    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 3,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 20,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 133,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 40,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    disposeA()
    disposeB()
  })

  it('coexists across duplicated module instances sharing globalThis', async () => {
    const { EventEmitter } = await import('node:events')
    const points = await registerMetricRecorder()

    const firstLoad = await import('../mikro')
    const originalConnectA = jest.fn(() => Promise.resolve({ id: 'client-a' }))
    const poolA = Object.assign(new EventEmitter(), {
      totalCount: 18,
      idleCount: 2,
      waitingCount: 40,
      options: { max: 20 },
      connect: originalConnectA,
    }) as unknown as ObservablePool
    const disposeA = firstLoad.instrumentPrimaryPool(poolA)
    const wrappedConnectA = poolA.connect

    jest.resetModules()

    const secondLoad = await import('../mikro')
    const originalConnectB = jest.fn(() => Promise.resolve({ id: 'client-b' }))
    const poolB = Object.assign(new EventEmitter(), {
      totalCount: 2,
      idleCount: 2,
      waitingCount: 0,
      options: { max: 20 },
      connect: originalConnectB,
    }) as unknown as ObservablePool
    const disposeB = secondLoad.instrumentPrimaryPool(poolB)

    expect(poolA.connect).toBe(wrappedConnectA)

    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    collectTelemetryMetrics()

    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 4,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 16,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 40,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 40,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    disposeA()
    disposeB()
    expect(poolA.connect).toBe(originalConnectA)
    expect(poolB.connect).toBe(originalConnectB)
  })

  it('disposes only the target pool while preserving gauges and wait_time for remaining pools', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()

    const originalConnectA = jest.fn(() => Promise.resolve({ id: 'client-a' }))
    const originalConnectB = jest.fn(() => Promise.resolve({ id: 'client-b' }))
    const poolA = Object.assign(new EventEmitter(), {
      totalCount: 15,
      idleCount: 3,
      waitingCount: 10,
      options: { max: 20 },
      connect: originalConnectA,
    }) as unknown as ObservablePool
    const poolB = Object.assign(new EventEmitter(), {
      totalCount: 6,
      idleCount: 2,
      waitingCount: 1,
      options: { max: 15 },
      connect: originalConnectB,
    }) as unknown as ObservablePool

    const timesA = [100, 350]
    const timesB = [1_000, 1_750, 2_000, 2_500]
    const disposeA = instrumentPrimaryPool(poolA, () => timesA.shift() ?? 350)
    const disposeB = instrumentPrimaryPool(poolB, () => timesB.shift() ?? 2_500)

    await poolA.connect()
    await poolB.connect()
    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toEqual([
      {
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        value: 0.25,
        labels: { pool: 'primary' },
        unit: 's',
      },
      {
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        value: 0.75,
        labels: { pool: 'primary' },
        unit: 's',
      },
    ])

    points.length = 0
    disposeA()
    expect(poolA.connect).toBe(originalConnectA)
    expect(poolB.connect).not.toBe(originalConnectB)

    collectTelemetryMetrics()
    await poolA.connect()
    await poolB.connect()

    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 2,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 4,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 1,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 15,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
      {
        kind: 'histogram',
        name: 'om.db.pool.wait_time',
        value: 0.5,
        labels: { pool: 'primary' },
        unit: 's',
      },
    ])

    points.length = 0
    disposeB()
    expect(poolB.connect).toBe(originalConnectB)
    collectTelemetryMetrics()
    expect(points).toEqual([])
  })

  it('re-instrumenting the same pool is idempotent and leaves other active pools intact', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()

    const originalConnectA = jest.fn(() => Promise.resolve({ id: 'client-a' }))
    const originalConnectB = jest.fn(() => Promise.resolve({ id: 'client-b' }))
    const poolA = Object.assign(new EventEmitter(), {
      totalCount: 10,
      idleCount: 2,
      waitingCount: 5,
      options: { max: 20 },
      connect: originalConnectA,
    }) as unknown as ObservablePool
    const poolB = Object.assign(new EventEmitter(), {
      totalCount: 4,
      idleCount: 1,
      waitingCount: 2,
      options: { max: 10 },
      connect: originalConnectB,
    }) as unknown as ObservablePool

    const disposeAFirst = instrumentPrimaryPool(poolA, () => 100)
    const disposeB = instrumentPrimaryPool(poolB, () => 200)
    const wrappedConnectB = poolB.connect
    const disposeASecond = instrumentPrimaryPool(poolA, () => 300)

    expect(poolB.connect).toBe(wrappedConnectB)
    await poolA.connect()
    collectTelemetryMetrics()

    expect(originalConnectA).toHaveBeenCalledTimes(1)
    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toHaveLength(1)
    expect(points.filter((point) => point.kind === 'gauge')).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 3,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 11,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 7,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 30,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    disposeAFirst()
    expect(poolA.connect).not.toBe(originalConnectA)
    disposeASecond()
    expect(poolA.connect).toBe(originalConnectA)
    expect(poolB.connect).toBe(wrappedConnectB)

    points.length = 0
    collectTelemetryMetrics()
    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 1,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 3,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 2,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 10,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    disposeB()
  })

  it('prunes ended pools during collection and skips already-ended pools', async () => {
    const { EventEmitter } = await import('node:events')
    const { instrumentPrimaryPool } = await import('../mikro')
    const { collectTelemetryMetrics } = await import('../../telemetry/runtime')
    const points = await registerMetricRecorder()

    const originalConnectA = jest.fn(() => Promise.resolve({ id: 'client-a' }))
    const originalConnectB = jest.fn(() => Promise.resolve({ id: 'client-b' }))
    const originalConnectEnded = jest.fn(() => Promise.resolve({ id: 'client-ended' }))
    const poolA = Object.assign(new EventEmitter(), {
      totalCount: 10,
      idleCount: 4,
      waitingCount: 3,
      options: { max: 20 },
      ended: false,
      connect: originalConnectA,
    }) as unknown as ObservablePool
    const poolB = Object.assign(new EventEmitter(), {
      totalCount: 5,
      idleCount: 1,
      waitingCount: 2,
      options: { max: 10 },
      ended: false,
      connect: originalConnectB,
    }) as unknown as ObservablePool
    const alreadyEndedPool = Object.assign(new EventEmitter(), {
      totalCount: 5,
      idleCount: 5,
      waitingCount: 0,
      options: { max: 10 },
      ended: true,
      connect: originalConnectEnded,
    }) as unknown as ObservablePool

    const disposeA = instrumentPrimaryPool(poolA)
    const disposeB = instrumentPrimaryPool(poolB)
    const disposeEnded = instrumentPrimaryPool(alreadyEndedPool)
    expect(alreadyEndedPool.connect).toBe(originalConnectEnded)

    poolA.ended = true
    collectTelemetryMetrics()
    expect(poolA.connect).toBe(originalConnectA)
    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 1,
        labels: { pool: 'primary', state: 'idle' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.connections',
        value: 4,
        labels: { pool: 'primary', state: 'used' },
        unit: '{connection}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.pending_requests',
        value: 2,
        labels: { pool: 'primary' },
        unit: '{request}',
      },
      {
        kind: 'gauge',
        name: 'om.db.pool.max',
        value: 10,
        labels: { pool: 'primary' },
        unit: '{connection}',
      },
    ])

    points.length = 0
    poolB.ended = true
    collectTelemetryMetrics()
    expect(poolB.connect).toBe(originalConnectB)
    expect(points).toEqual([])

    disposeA()
    disposeB()
    disposeEnded()
  })
})

describe('getOrm globalThis sharing across duplicated module loads', () => {
  const GLOBAL_ENTITIES_KEY = '__openMercatoOrmEntities__'
  const GLOBAL_ORM_STATES_KEY = Symbol.for('@open-mercato/shared.ormStates')
  const GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY = Symbol.for(
    '@open-mercato/shared.primaryPoolInstrumentation',
  )
  const GLOBAL_RUNTIME_KEY = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
  const originalEntities = (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY]
  const originalDatabaseUrl = process.env.DATABASE_URL
  const originalPoolMax = process.env.DB_POOL_MAX

  const clearOrmGlobals = async () => {
    const symbolStore = globalThis as unknown as Record<
      symbol,
      { entries?: Map<unknown, { dispose(): void }> } | undefined
    >
    const instrumentationStore = symbolStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY]
    if (instrumentationStore?.entries instanceof Map) {
      for (const entry of Array.from(instrumentationStore.entries.values())) {
        entry.dispose()
      }
    }
    delete symbolStore[GLOBAL_PRIMARY_POOL_INSTRUMENTATION_KEY]
    delete symbolStore[GLOBAL_ORM_STATES_KEY]
    delete symbolStore[GLOBAL_RUNTIME_KEY]

    const {
      resetTelemetryMetricCollectors,
      resetTelemetryRuntime,
    } = await import('../../telemetry/runtime')
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
  }

  beforeEach(async () => {
    jest.resetModules()
    await clearOrmGlobals()
    process.env.DATABASE_URL = 'postgresql://test@127.0.0.1:1/disposable'
    process.env.DB_POOL_MAX = '20'
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await clearOrmGlobals()
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
    if (originalPoolMax === undefined) delete process.env.DB_POOL_MAX
    else process.env.DB_POOL_MAX = originalPoolMax
    if (typeof originalEntities === 'undefined') {
      delete (globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY]
    } else {
      ;(globalThis as Record<string, unknown>)[GLOBAL_ENTITIES_KEY] = originalEntities
    }
  })

  it('shares a single MikroORM instance and primary pool across duplicated module loads and reports om.db.pool.max = DB_POOL_MAX', async () => {
    const { EventEmitter } = await import('node:events')
    const { MikroORM } = await import('@mikro-orm/core')
    const { collectTelemetryMetrics, registerTelemetryRuntime } = await import('../../telemetry/runtime')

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

    const createdPools: ObservablePool[] = []
    const initSpy = jest.spyOn(MikroORM, 'init').mockImplementation(async (options) => {
      const pool = Object.assign(new EventEmitter(), {
        totalCount: 4,
        idleCount: 1,
        waitingCount: 0,
        options: { max: (options.pool as { max?: number } | undefined)?.max ?? 20 },
        ended: false,
        end: jest.fn(async () => {}),
        connect: jest.fn(() => Promise.resolve({ id: 'client' })),
      }) as unknown as ObservablePool
      createdPools.push(pool)
      const driverOptions = options.driverOptions as { onPoolCreated(created: ObservablePool): void }
      return {
        em: {
          getConnection: () => ({
            getClient: () => {
              driverOptions.onPoolCreated(pool)
              return {}
            },
          }),
        },
        close: jest.fn(async () => {}),
      } as unknown as Awaited<ReturnType<typeof MikroORM.init>>
    })

    const firstLoad = await import('../mikro')
    firstLoad.registerOrmEntities([])
    const firstOrm = await firstLoad.getOrm()

    jest.resetModules()

    const secondLoad = await import('../mikro')
    const secondOrm = await secondLoad.getOrm()

    expect(secondOrm).toBe(firstOrm)
    expect(initSpy).toHaveBeenCalledTimes(1)
    expect(createdPools).toHaveLength(1)

    collectTelemetryMetrics()

    const maxMetric = points.find((point) => point.name === 'om.db.pool.max')
    expect(maxMetric).toEqual({
      kind: 'gauge',
      name: 'om.db.pool.max',
      value: 20,
      labels: { pool: 'primary' },
      unit: '{connection}',
    })
  })

  it('deduplicates concurrent getOrm initialization across duplicated module loads', async () => {
    const { MikroORM } = await import('@mikro-orm/core')
    let finishInit!: (orm: Awaited<ReturnType<typeof MikroORM.init>>) => void
    const initPromise = new Promise<Awaited<ReturnType<typeof MikroORM.init>>>((resolve) => {
      finishInit = resolve
    })
    const initSpy = jest.spyOn(MikroORM, 'init').mockImplementation(() => initPromise)
    const stubbedOrm = {
      em: { getConnection: () => ({ getClient: () => ({}) }) },
      close: jest.fn(async () => {}),
    } as unknown as Awaited<ReturnType<typeof MikroORM.init>>

    const firstLoad = await import('../mikro')
    firstLoad.registerOrmEntities([])
    const firstPending = firstLoad.getOrm()

    jest.resetModules()

    const secondLoad = await import('../mikro')
    const secondPending = secondLoad.getOrm()

    expect(initSpy).toHaveBeenCalledTimes(1)
    finishInit(stubbedOrm)

    const [firstOrm, secondOrm] = await Promise.all([firstPending, secondPending])
    expect(firstOrm).toBe(stubbedOrm)
    expect(secondOrm).toBe(stubbedOrm)
  })
})
