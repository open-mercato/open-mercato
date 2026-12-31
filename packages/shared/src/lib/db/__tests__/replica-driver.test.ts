import { EventEmitter } from 'node:events'
import { Configuration } from '@mikro-orm/core'
import { PostgreSqlConnection } from '@mikro-orm/postgresql'
import {
  collectTelemetryMetrics,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '../../telemetry/runtime'
import {
  createReplicaAwareDriver,
  instrumentReplicaPool,
  ReplicaHealth,
  ReplicaPostgreSqlConnection,
  type ReplicaAwarePostgreSqlDriver,
} from '../replica-driver'
import {
  hasRoutedReadsInScope,
  registerReadReplicaRouter,
  replicaFallbackReason,
  resolveReadRoute,
  tagReplicaFailure,
  withReadReplica,
} from '../read-routing'

type Clock = { now: number }

function createDriver(
  replicaCount: number,
  clock: Clock,
  overrides: { maxLagMs?: number; replicaModules?: readonly (string | undefined)[] } = {},
): ReplicaAwarePostgreSqlDriver {
  const Driver = createReplicaAwareDriver({
    sources: new Set(['api']),
    failureCooldownMs: 1_000,
    now: () => clock.now,
    ...overrides,
  })
  const config = new Configuration({
    driver: Driver,
    clientUrl: 'postgresql://app@primary.internal:5432/mercato',
    replicas: Array.from({ length: replicaCount }, (_, index) => ({
      name: `replica:${index}`,
      clientUrl: `postgresql://app@replica-${index}.internal:5432/mercato`,
      driverOptions: { max: 2 },
    })),
    preferReadReplicas: true,
  }, false)
  return config.getDriver() as ReplicaAwarePostgreSqlDriver
}

function connectionError(code = 'ECONNREFUSED'): Error {
  const error = Object.assign(new Error(`connect ${code}`), { code })
  tagReplicaFailure(error, 'replica:0')
  return error
}

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

function inScope<T>(callback: () => Promise<T>, module?: string): Promise<T> {
  return withReadReplica(callback, { source: 'api', module })
}

afterEach(() => {
  jest.restoreAllMocks()
  registerReadReplicaRouter(undefined)
})

describe('ReplicaAwarePostgreSqlDriver', () => {
  test('builds one replica connection per configured URL, with its own pool options', () => {
    const driver = createDriver(2, { now: 0 })
    const replicas = driver.readReplicas()
    expect(replicas).toHaveLength(2)
    expect(replicas.every((replica) => replica instanceof ReplicaPostgreSqlConnection)).toBe(true)
    expect(replicas.map((replica) => replica.health.id)).toEqual(['replica:0', 'replica:1'])
    expect(replicas[1].primary).toBe(driver.getConnection('write'))
  })

  test('routes as soon as the driver exists, because MikroORM v7 never calls connect() on init', async () => {
    const driver = createDriver(1, { now: 0 })
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(driver.readReplicas()[0])
    })
  })

  test('closing a stale driver does not unregister the active one', async () => {
    const stale = createDriver(1, { now: 0 })
    const active = createDriver(1, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'close').mockResolvedValue(undefined)
    await stale.close(true)
    await inScope(async () => {
      expect(active.getConnection('read')).toBe(active.readReplicas()[0])
    })
  })

  test('writes and reads outside a scope use the primary', async () => {
    const driver = createDriver(2, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    await driver.connect()
    const primary = driver.getConnection('write')
    expect(driver.getConnection('read')).toBe(primary)
    await inScope(async () => {
      expect(driver.getConnection('write')).toBe(primary)
      expect(driver.getConnection('read')).toBe(primary)
    })
  })

  test('eligible reads rotate round-robin over healthy replicas', async () => {
    const driver = createDriver(3, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    await driver.connect()
    const [first, second, third] = driver.readReplicas()
    await inScope(async () => {
      expect([1, 2, 3, 4].map(() => driver.getConnection('read'))).toEqual([first, second, third, first])
      expect(hasRoutedReadsInScope()).toBe(true)
    })
  })

  test('a single replica is used directly and falls back while cooling down', async () => {
    const clock = { now: 0 }
    const driver = createDriver(1, clock)
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    await driver.connect()
    const [replica] = driver.readReplicas()
    const primary = driver.getConnection('write')
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(replica)
      replica.health.reportFailure('connection', connectionError())
      expect(driver.getConnection('read')).toBe(primary)
    })
  })

  test('a sticky scope stays on the primary after the first write-connection request', async () => {
    const driver = createDriver(2, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    await driver.connect()
    const primary = driver.getConnection('write')
    await inScope(async () => {
      expect(driver.getConnection('read')).not.toBe(primary)
      driver.getConnection('write')
      expect(driver.getConnection('read')).toBe(primary)
    })
  })

  test('driver.execute (native writes, em.execute) pins the scope to the primary', async () => {
    const driver = createDriver(2, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    jest.spyOn(PostgreSqlConnection.prototype, 'execute').mockResolvedValue({ affectedRows: 1 } as never)
    await driver.connect()
    await inScope(async () => {
      await driver.execute('insert into t values (1)', [], 'run')
      expect(resolveReadRoute().reason).toBe('sticky')
    })
  })

  test('with every replica out of rotation reads use the primary', async () => {
    const driver = createDriver(2, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    await driver.connect()
    for (const replica of driver.readReplicas()) replica.health.reportFailure('connection', connectionError())
    await inScope(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'unhealthy' })
      expect(driver.getConnection('read')).toBe(driver.getConnection('write'))
    })
  })

  test('a replica that fails to connect at boot does not fail connect and starts out of rotation', async () => {
    const driver = createDriver(2, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockImplementation(async function (this: PostgreSqlConnection) {
      if (this instanceof ReplicaPostgreSqlConnection && this.health.id === 'replica:0') throw connectionError()
    })
    await expect(driver.connect()).resolves.toBe(driver.getConnection('write'))
    const [down, up] = driver.readReplicas()
    expect(down.health.status).toBe('cooling')
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(up)
      expect(driver.getConnection('read')).toBe(up)
    })
  })

  test('a replica statement that fails for a connection reason is retried on the primary', async () => {
    const driver = createDriver(1, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    const execute = jest.spyOn(PostgreSqlConnection.prototype, 'execute').mockImplementation(async function (this: PostgreSqlConnection) {
      if (this instanceof ReplicaPostgreSqlConnection) {
        const error = connectionError()
        this.health.reportFailure('connection', error)
        throw error
      }
      return [{ id: 'from-primary' }] as never
    })
    await driver.connect()
    await inScope(async () => {
      const connection = driver.getConnection('read')
      expect(connection).toBeInstanceOf(ReplicaPostgreSqlConnection)
      await expect(connection.execute('select 1')).resolves.toEqual([{ id: 'from-primary' }])
      expect(driver.getConnection('read')).toBe(driver.getConnection('write'))
    })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  test('a read-only rejection on a replica retries on the primary and pins the scope', async () => {
    const driver = createDriver(1, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    jest.spyOn(PostgreSqlConnection.prototype, 'execute').mockImplementation(async function (this: PostgreSqlConnection) {
      if (this instanceof ReplicaPostgreSqlConnection) {
        const error = Object.assign(new Error('cannot execute UPDATE in a read-only transaction'), { code: '25006' })
        tagReplicaFailure(error, 'replica:0')
        throw error
      }
      return { affectedRows: 1 } as never
    })
    await driver.connect()
    await inScope(async () => {
      await expect(driver.getConnection('read').execute('update t set a = 1', [], 'run')).resolves.toEqual({ affectedRows: 1 })
      expect(resolveReadRoute().reason).toBe('sticky')
      expect(driver.readReplicas()[0].health.status).toBe('healthy')
    })
  })

  test('SQL errors on a replica are not retried and do not affect health', async () => {
    const driver = createDriver(1, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    const execute = jest.spyOn(PostgreSqlConnection.prototype, 'execute').mockImplementation(async () => {
      const error = Object.assign(new Error('relation "nope" does not exist'), { code: '42P01' })
      tagReplicaFailure(error, 'replica:0')
      throw error
    })
    await driver.connect()
    await inScope(async () => {
      await expect(driver.getConnection('read').execute('select * from nope')).rejects.toThrow('does not exist')
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(driver.readReplicas()[0].health.status).toBe('healthy')
  })

  test('close unregisters the router', async () => {
    const driver = createDriver(1, { now: 0 })
    jest.spyOn(PostgreSqlConnection.prototype, 'connect').mockResolvedValue(undefined)
    jest.spyOn(PostgreSqlConnection.prototype, 'close').mockResolvedValue(undefined)
    await driver.connect()
    await driver.close(true)
    await inScope(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'ineligible' })
    })
  })
})

describe('per-module replica groups', () => {
  test('a module with its own replicas reads only from them; other modules use the shared ones', async () => {
    const driver = createDriver(4, { now: 0 }, { replicaModules: [undefined, undefined, 'catalog', 'catalog'] })
    const [shared0, shared1, catalog0, catalog1] = driver.readReplicas()
    expect(driver.readReplicas().map((replica) => replica.health.id)).toEqual(['replica:0', 'replica:1', 'replica:catalog:0', 'replica:catalog:1'])
    await inScope(async () => {
      expect([1, 2, 3].map(() => driver.getConnection('read'))).toEqual([catalog0, catalog1, catalog0])
    }, 'catalog')
    await inScope(async () => {
      expect([1, 2, 3].map(() => driver.getConnection('read'))).toEqual([shared0, shared1, shared0])
    }, 'sales')
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(shared1)
    })
  })

  test('a module whose own replicas are all out reads from the primary, not the shared replicas', async () => {
    const driver = createDriver(2, { now: 0 }, { replicaModules: [undefined, 'catalog'] })
    const [, catalog0] = driver.readReplicas()
    catalog0.health.reportFailure('connection', connectionError())
    await inScope(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'unhealthy' })
      expect(driver.getConnection('read')).toBe(driver.getConnection('write'))
    }, 'catalog')
    await inScope(async () => {
      expect(resolveReadRoute().target).toBe('replica')
    }, 'sales')
  })

  test('with only module replicas configured, other modules read from the primary', async () => {
    const driver = createDriver(1, { now: 0 }, { replicaModules: ['search'] })
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(driver.readReplicas()[0])
    }, 'search')
    await inScope(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'unconfigured' })
      expect(driver.getConnection('read')).toBe(driver.getConnection('write'))
    }, 'catalog')
  })

  test('a declared module whose list held only the primary reads from the primary, not the shared replicas', async () => {
    const Driver = createReplicaAwareDriver({
      sources: new Set(['api']),
      failureCooldownMs: 1_000,
      replicaModules: [undefined],
      dedicatedModules: new Set(['catalog']),
    })
    const driver = new Configuration({
      driver: Driver,
      clientUrl: 'postgresql://app@primary.internal:5432/mercato',
      replicas: [{ name: 'replica:0', clientUrl: 'postgresql://app@replica-0.internal:5432/mercato' }],
      preferReadReplicas: true,
    }, false).getDriver() as ReplicaAwarePostgreSqlDriver
    await inScope(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'unconfigured' })
      expect(driver.getConnection('read')).toBe(driver.getConnection('write'))
    }, 'catalog')
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(driver.readReplicas()[0])
    }, 'sales')
  })

  test('module ids are matched case-insensitively', async () => {
    const driver = createDriver(2, { now: 0 }, { replicaModules: [undefined, 'catalog'] })
    await inScope(async () => {
      expect(driver.getConnection('read')).toBe(driver.readReplicas()[1])
    }, 'Catalog')
  })
})

describe('ReplicaHealth', () => {
  test('half-open recovery needs one successful probe and a failed probe restarts the cooldown', async () => {
    const clock = { now: 0 }
    const ping = jest.fn<Promise<void>, []>()
    const health = new ReplicaHealth('replica:0', 1_000, () => clock.now, ping)
    health.reportFailure('connection', connectionError())
    expect(health.isAvailable()).toBe(false)
    expect(ping).not.toHaveBeenCalled()

    clock.now = 1_000
    ping.mockRejectedValueOnce(connectionError())
    expect(health.isAvailable()).toBe(false)
    await flush()
    expect(ping).toHaveBeenCalledTimes(1)
    expect(health.status).toBe('cooling')

    clock.now = 1_500
    expect(health.isAvailable()).toBe(false)
    expect(ping).toHaveBeenCalledTimes(1)

    clock.now = 2_000
    ping.mockResolvedValueOnce(undefined)
    expect(health.isAvailable()).toBe(false)
    await flush()
    expect(health.status).toBe('healthy')
    expect(health.isAvailable()).toBe(true)
  })

  test('concurrent availability checks start one probe', async () => {
    const clock = { now: 0 }
    let release!: () => void
    const ping = jest.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const health = new ReplicaHealth('replica:0', 100, () => clock.now, ping)
    health.reportFailure('connection', connectionError())
    clock.now = 100
    health.isAvailable()
    health.isAvailable()
    health.isAvailable()
    expect(ping).toHaveBeenCalledTimes(1)
    release()
    await flush()
    expect(health.isAvailable()).toBe(true)
  })

  test('a recovery conflict opens the breaker only when it repeats within the cooldown', () => {
    const clock = { now: 0 }
    const health = new ReplicaHealth('replica:0', 1_000, () => clock.now, async () => undefined)
    health.reportFailure('recovery-conflict', new Error('conflict with recovery'))
    expect(health.isAvailable()).toBe(true)
    clock.now = 2_000
    health.reportFailure('recovery-conflict', new Error('conflict with recovery'))
    expect(health.isAvailable()).toBe(true)
    clock.now = 2_500
    health.reportFailure('recovery-conflict', new Error('conflict with recovery'))
    expect(health.isAvailable()).toBe(false)
  })

  test('a pending verification runs before the ping, and a non-connection failure disables the replica', async () => {
    const clock = { now: 0 }
    const ping = jest.fn(async () => undefined)
    const health = new ReplicaHealth('replica:0', 100, () => clock.now, ping)
    health.reportFailure('connection', connectionError())
    health.requireVerification(async () => { throw new Error('[internal] tenant boundary role check failed') })
    clock.now = 100
    health.isAvailable()
    await flush()
    expect(ping).not.toHaveBeenCalled()
    expect(health.status).toBe('disabled')
    clock.now = 10_000
    expect(health.isAvailable()).toBe(false)
  })

  test('a ping failure of any kind restarts the cooldown instead of disabling the replica', async () => {
    const clock = { now: 0 }
    const ping = jest.fn<Promise<void>, []>()
      .mockRejectedValueOnce(Object.assign(new Error('sorry, too many clients already'), { code: '53300' }))
      .mockRejectedValueOnce(new Error('[internal] Tenant boundary invocation has completed'))
      .mockResolvedValueOnce(undefined)
    const health = new ReplicaHealth('replica:0', 100, () => clock.now, ping)
    health.reportFailure('connection', connectionError())
    for (const at of [100, 200]) {
      clock.now = at
      health.isAvailable()
      await flush()
      expect(health.status).toBe('cooling')
    }
    clock.now = 300
    health.isAvailable()
    await flush()
    expect(health.status).toBe('healthy')
  })

  test('the recovery probe runs outside the request that noticed the cooldown expired', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const clock = { now: 0 }
    const seen: string[] = []
    const health = new ReplicaHealth('replica:0', 100, () => clock.now, async () => {
      seen.push(resolveReadRoute().reason)
    })
    health.reportFailure('connection', connectionError())
    clock.now = 100
    await inScope(async () => {
      health.isAvailable()
    })
    await flush()
    expect(seen).toEqual(['ineligible'])
  })

  test('lag above the limit takes the replica out until it recovers', () => {
    const health = new ReplicaHealth('replica:0', 100, () => 0, async () => undefined)
    health.setLag(50, 100)
    expect(health.isAvailable()).toBe(true)
    health.setLag(250, 100)
    expect(health.isAvailable()).toBe(false)
    health.setLag(0, 100)
    expect(health.isAvailable()).toBe(true)
  })
})

describe('replica lag probe', () => {
  test('marks a lagging replica out of rotation', async () => {
    const driver = createDriver(2, { now: 0 }, { maxLagMs: 100 })
    const [lagging, fresh] = driver.readReplicas()
    jest.spyOn(lagging, 'readLagMs').mockResolvedValue(5_000)
    jest.spyOn(fresh, 'readLagMs').mockResolvedValue(10)
    await driver.probeLag(100)
    expect(lagging.health.isAvailable()).toBe(false)
    expect(lagging.health.currentLagMs).toBe(5_000)
    expect(fresh.health.isAvailable()).toBe(true)
  })

  test('an unexpected lag probe error does not disable the lag gate', async () => {
    const driver = createDriver(1, { now: 0 }, { maxLagMs: 100 })
    const [replica] = driver.readReplicas()
    const readLag = jest.spyOn(replica, 'readLagMs')
      .mockRejectedValueOnce(new Error('[internal] Tenant boundary invocation has completed'))
      .mockResolvedValueOnce(500)
    await driver.probeLag(100)
    await driver.probeLag(100)
    expect(readLag).toHaveBeenCalledTimes(2)
    expect(replica.health.isAvailable()).toBe(false)
  })

  test('disables itself when the lag functions are unavailable (Aurora)', async () => {
    const driver = createDriver(1, { now: 0 }, { maxLagMs: 100 })
    const [replica] = driver.readReplicas()
    const readLag = jest.spyOn(replica, 'readLagMs')
      .mockRejectedValueOnce(Object.assign(new Error('function pg_last_wal_receive_lsn() does not exist'), { code: '42883' }))
    await driver.probeLag(100)
    await driver.probeLag(100)
    expect(readLag).toHaveBeenCalledTimes(1)
    expect(replica.health.isAvailable()).toBe(true)
  })

  test('a connection failure during the lag probe keeps the probe enabled', async () => {
    const driver = createDriver(1, { now: 0 }, { maxLagMs: 100 })
    const [replica] = driver.readReplicas()
    const readLag = jest.spyOn(replica, 'readLagMs')
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce(500)
    await driver.probeLag(100)
    await driver.probeLag(100)
    expect(readLag).toHaveBeenCalledTimes(2)
    expect(replica.health.isAvailable()).toBe(false)
  })
})

describe('instrumentReplicaPool', () => {
  function createPool() {
    const pool = Object.assign(new EventEmitter(), {
      connect: jest.fn<Promise<unknown>, unknown[]>(),
    })
    return pool
  }

  test('tags and counts connection failures on acquire', async () => {
    const pool = createPool()
    const health = new ReplicaHealth('replica:3', 1_000, () => 0, async () => undefined)
    pool.connect.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    instrumentReplicaPool(pool as never, health)
    const failure = await (pool.connect as () => Promise<unknown>)().catch((error: unknown) => error)
    expect(replicaFallbackReason(failure)).toBe('connection')
    expect(health.status).toBe('cooling')
  })

  test('opens circuit breaker and marks fallback on EAI_AGAIN DNS failure during acquire', async () => {
    const pool = createPool()
    const health = new ReplicaHealth('replica:0', 1_000, () => 0, async () => undefined)
    pool.connect.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo EAI_AGAIN standby'), { code: 'EAI_AGAIN' }))
    instrumentReplicaPool(pool as never, health)
    const failure = await (pool.connect as () => Promise<unknown>)().catch((error: unknown) => error)
    expect(replicaFallbackReason(failure)).toBe('connection')
    expect(health.status).toBe('cooling')
  })

  test('tags statement errors on clients, in promise and callback form, without affecting health for SQL errors', async () => {
    const pool = createPool()
    const health = new ReplicaHealth('replica:0', 1_000, () => 0, async () => undefined)
    instrumentReplicaPool(pool as never, health)
    const sqlError = Object.assign(new Error('syntax error'), { code: '42601' })
    const client = Object.assign(new EventEmitter(), {
      query: jest.fn((...args: unknown[]) => {
        const callback = args[args.length - 1]
        if (typeof callback === 'function') {
          callback(Object.assign(new Error('Connection terminated unexpectedly'), {}))
          return undefined
        }
        return Promise.reject(sqlError)
      }),
    })
    pool.emit('connect', client)
    const rejected = await (client.query as (sql: string) => Promise<unknown>)('select').catch((error: unknown) => error)
    expect(rejected).toBe(sqlError)
    expect(replicaFallbackReason(rejected)).toBeNull()
    expect(health.status).toBe('healthy')

    const callbackError = await new Promise<unknown>((resolve) => {
      (client.query as (sql: string, cb: (error: unknown) => void) => void)('select', resolve)
    })
    expect(replicaFallbackReason(callbackError)).toBe('connection')
    expect(health.status).toBe('cooling')
  })

  test('passes submittables (cursors) through untouched', () => {
    const pool = createPool()
    const health = new ReplicaHealth('replica:0', 1_000, () => 0, async () => undefined)
    instrumentReplicaPool(pool as never, health)
    const cursor = { submit: () => undefined }
    const client = Object.assign(new EventEmitter(), { query: jest.fn((value: unknown) => value) })
    pool.emit('connect', client)
    expect((client.query as (value: unknown) => unknown)(cursor)).toBe(cursor)
  })
})

describe('replica pool saturation telemetry', () => {
  const GLOBAL_POOL_INSTRUMENTATION_KEY = Symbol.for(
    '@open-mercato/shared.primaryPoolInstrumentation',
  )
  const originalBackend = process.env.TELEMETRY_BACKEND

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

  test('reports connections, pending_requests, max, and wait_time under replica:<i> and replica:<module>:<i> before onPoolCreated', async () => {
    const points = registerMetricRecorder()
    const driver = createDriver(2, { now: 0 }, { replicaModules: [undefined, 'catalog'] })
    const [sharedReplica, moduleReplica] = driver.readReplicas()

    let sharedCapturedOnPoolCreated: ((pool: unknown) => void) | undefined
    let moduleCapturedOnPoolCreated: ((pool: unknown) => void) | undefined
    jest.spyOn(PostgreSqlConnection.prototype, 'createKyselyDialect').mockImplementation(function (
      this: PostgreSqlConnection,
      overrides: unknown,
    ) {
      const hook = (overrides as { onPoolCreated?: (pool: unknown) => void } | undefined)?.onPoolCreated
      if (this === sharedReplica) sharedCapturedOnPoolCreated = hook
      if (this === moduleReplica) moduleCapturedOnPoolCreated = hook
      return {} as ReturnType<PostgreSqlConnection['createKyselyDialect']>
    })
    jest.spyOn(PostgreSqlConnection.prototype, 'close').mockResolvedValue(undefined)

    const observedOrder: string[] = []
    const sharedOriginalConnect = jest.fn(async () => ({ id: 'shared-client' }))
    const sharedPool = Object.assign(new EventEmitter(), {
      totalCount: 5,
      idleCount: 2,
      waitingCount: 3,
      options: { max: 8 },
      ended: false,
      connect: sharedOriginalConnect,
    })
    const moduleOriginalConnect = jest.fn(async () => ({ id: 'module-client' }))
    const modulePool = Object.assign(new EventEmitter(), {
      totalCount: 3,
      idleCount: 1,
      waitingCount: 1,
      options: { max: 6 },
      ended: false,
      connect: moduleOriginalConnect,
    })

    sharedReplica.createKyselyDialect({
      onPoolCreated: (pool: { connect: unknown }) => {
        observedOrder.push(pool.connect !== sharedOriginalConnect ? 'wrapped-before-configure' : 'unwrapped')
      },
    } as never)
    moduleReplica.createKyselyDialect({} as never)

    sharedCapturedOnPoolCreated?.(sharedPool)
    moduleCapturedOnPoolCreated?.(modulePool)

    expect(observedOrder).toEqual(['wrapped-before-configure'])

    await (sharedPool.connect as () => Promise<unknown>)()
    await (modulePool.connect as () => Promise<unknown>)()
    collectTelemetryMetrics()

    expect(points.filter((point) => point.name === 'om.db.pool.wait_time')).toEqual([
      expect.objectContaining({ kind: 'histogram', name: 'om.db.pool.wait_time', labels: { pool: 'replica:0' }, unit: 's' }),
      expect.objectContaining({ kind: 'histogram', name: 'om.db.pool.wait_time', labels: { pool: 'replica:catalog:0' }, unit: 's' }),
    ])

    const poolGauges = points.filter((point) => point.name.startsWith('om.db.pool.') && point.kind === 'gauge')
    expect(poolGauges).toEqual([
      { kind: 'gauge', name: 'om.db.pool.connections', value: 2, labels: { pool: 'replica:0', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 3, labels: { pool: 'replica:0', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 3, labels: { pool: 'replica:0' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 8, labels: { pool: 'replica:0' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 1, labels: { pool: 'replica:catalog:0', state: 'idle' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.connections', value: 2, labels: { pool: 'replica:catalog:0', state: 'used' }, unit: '{connection}' },
      { kind: 'gauge', name: 'om.db.pool.pending_requests', value: 1, labels: { pool: 'replica:catalog:0' }, unit: '{request}' },
      { kind: 'gauge', name: 'om.db.pool.max', value: 6, labels: { pool: 'replica:catalog:0' }, unit: '{connection}' },
    ])
    expect(points.filter((point) => point.name === 'om.db.replica.healthy')).toEqual([
      { kind: 'gauge', name: 'om.db.replica.healthy', value: 1, labels: { pool: 'replica:0' } },
      { kind: 'gauge', name: 'om.db.replica.healthy', value: 1, labels: { pool: 'replica:catalog:0' } },
    ])

    // Ending one replica pool removes it while leaving the other active.
    points.length = 0
    sharedPool.ended = true
    collectTelemetryMetrics()
    expect(points.filter((point) => point.labels?.pool === 'replica:0' && point.name.startsWith('om.db.pool.'))).toEqual([])
    expect(points.filter((point) => point.labels?.pool === 'replica:catalog:0' && point.name.startsWith('om.db.pool.'))).toHaveLength(4)

    // Closing the driver disposes remaining replica pool instrumentation.
    points.length = 0
    await driver.close(true)
    collectTelemetryMetrics()
    expect(points.filter((point) => point.name.startsWith('om.db.pool.'))).toEqual([])
  })

  test('skips telemetry connect wrapping for replicas when telemetry is off', async () => {
    const driver = createDriver(1, { now: 0 })
    const [replica] = driver.readReplicas()

    let capturedOnPoolCreated: ((pool: unknown) => void) | undefined
    jest.spyOn(PostgreSqlConnection.prototype, 'createKyselyDialect').mockImplementation((overrides: unknown) => {
      capturedOnPoolCreated = (overrides as { onPoolCreated?: (pool: unknown) => void } | undefined)?.onPoolCreated
      return {} as ReturnType<PostgreSqlConnection['createKyselyDialect']>
    })
    jest.spyOn(PostgreSqlConnection.prototype, 'close').mockResolvedValue(undefined)

    const pool = Object.assign(new EventEmitter(), {
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      options: { max: 2 },
      connect: jest.fn(async () => ({ id: 'client' })),
    })

    replica.createKyselyDialect({} as never)
    capturedOnPoolCreated?.(pool)
    const connectAfterCreate = pool.connect

    // Disposing does not change pool.connect because no telemetry connect wrapper was installed.
    await driver.close(true)
    expect(pool.connect).toBe(connectAfterCreate)
  })

  test('explicitly ends an un-ended replica pool on close when super.close did not drain it', async () => {
    const driver = createDriver(1, { now: 0 })
    const [replica] = driver.readReplicas()

    let capturedOnPoolCreated: ((pool: unknown) => void) | undefined
    jest.spyOn(PostgreSqlConnection.prototype, 'createKyselyDialect').mockImplementation((overrides: unknown) => {
      capturedOnPoolCreated = (overrides as { onPoolCreated?: (pool: unknown) => void } | undefined)?.onPoolCreated
      return {} as ReturnType<PostgreSqlConnection['createKyselyDialect']>
    })
    jest.spyOn(PostgreSqlConnection.prototype, 'close').mockResolvedValue(undefined)

    const pool = Object.assign(new EventEmitter(), {
      ended: false,
      connect: jest.fn(async () => ({ id: 'client' })),
      end: jest.fn(async function (this: { ended: boolean }) {
        this.ended = true
      }),
    })

    replica.createKyselyDialect({} as never)
    capturedOnPoolCreated?.(pool)

    await replica.close(true)
    expect(pool.end).toHaveBeenCalledTimes(1)
    expect(pool.ended).toBe(true)
  })
})
