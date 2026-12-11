import { EventEmitter } from 'node:events'
import type { AppMikroORM } from '../mikro'

const entitiesKey = '__openMercatoOrmEntities__'
const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
const ormStatesKey = Symbol.for('@open-mercato/shared.ormStates')
const primaryPoolInstrumentationKey = Symbol.for('@open-mercato/shared.primaryPoolInstrumentation')
const globals = globalThis as Record<string, unknown>
const symbolGlobals = globalThis as Record<symbol, unknown>
const originalEntities = globals[entitiesKey]
const originalDatabaseUrl = process.env.DATABASE_URL

function stubOrm(getClient = () => ({})): AppMikroORM {
  return { em: { getConnection: () => ({ getClient }) } } as unknown as AppMikroORM
}

beforeEach(() => {
  jest.resetModules()
  delete symbolGlobals[runtimeKey]
  delete symbolGlobals[ormStatesKey]
  delete symbolGlobals[primaryPoolInstrumentationKey]
  process.env.DATABASE_URL = 'postgresql://localhost/orm_initialization_test'
})

afterEach(() => {
  jest.restoreAllMocks()
  delete symbolGlobals[runtimeKey]
  delete symbolGlobals[ormStatesKey]
  delete symbolGlobals[primaryPoolInstrumentationKey]
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDatabaseUrl
  if (originalEntities === undefined) delete globals[entitiesKey]
  else globals[entitiesKey] = originalEntities
})

test('registers the lazily created primary executor without checking out a PostgreSQL connection', async () => {
  const { defineEntity, p } = await import('@mikro-orm/core')
  const { Pool } = await import('pg')
  const { getOrm, registerOrmEntities } = await import('../mikro')
  const { currentDatabaseReadVisibilityKey, isDatabaseRuntimeEnabled } = await import('../runtime')
  process.env.DATABASE_URL = 'postgresql://test@127.0.0.1:1/disposable'
  const checkouts = jest.spyOn(Pool.prototype, 'connect')
  registerOrmEntities([defineEntity({
    name: 'CoverageRegistrationFixture',
    properties: { id: p.integer().primary() },
  })])

  const orm = await getOrm()
  try {
    const pooled = orm.em.fork().getKysely()
    expect(isDatabaseRuntimeEnabled()).toBe(false)
    expect(orm.em.fork().getKysely()).toBe(pooled)
    expect(currentDatabaseReadVisibilityKey(pooled)).toBe('')
    expect(checkouts).not.toHaveBeenCalled()
  } finally {
    await orm.close(true)
  }
})

test('concurrent callers share one initialization and retain the resulting ORM', async () => {
  const { MikroORM } = await import('@mikro-orm/core')
  const { getOrm, registerOrmEntities } = await import('../mikro')
  registerOrmEntities([])
  const instance = stubOrm()
  let finishInitialization!: (orm: AppMikroORM) => void
  const initialization = new Promise<AppMikroORM>((resolve) => {
    finishInitialization = resolve
  })
  const initialize = jest.spyOn(MikroORM, 'init').mockImplementation(() => initialization)

  const callers = Array.from({ length: 8 }, () => getOrm())
  expect(initialize).toHaveBeenCalledTimes(1)
  finishInitialization(instance)
  const results = await Promise.all(callers)

  expect(results.every((result) => result === instance)).toBe(true)
  expect(await getOrm()).toBe(instance)
  expect(initialize).toHaveBeenCalledTimes(1)
})

test('all waiting callers receive initialization failure and a later call can retry', async () => {
  const { MikroORM } = await import('@mikro-orm/core')
  const { getOrm, registerOrmEntities } = await import('../mikro')
  registerOrmEntities([])
  const failure = new Error('Database unavailable')
  const instance = stubOrm()
  const initialize = jest.spyOn(MikroORM, 'init')
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(instance)

  const results = await Promise.allSettled([getOrm(), getOrm(), getOrm()])

  expect(results).toEqual(Array.from({ length: 3 }, () => ({ status: 'rejected', reason: failure })))
  expect(initialize).toHaveBeenCalledTimes(1)
  expect(await getOrm()).toBe(instance)
  expect(initialize).toHaveBeenCalledTimes(2)
})

test('the primary pool releases disconnected borrowed clients exactly once', async () => {
  const { MikroORM } = await import('@mikro-orm/core')
  const { getOrm, registerOrmEntities } = await import('../mikro')
  registerOrmEntities([])

  const pool = Object.assign(new EventEmitter(), {
    connect: jest.fn(),
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
  })
  jest.spyOn(MikroORM, 'init').mockImplementation(async (options) => {
    const driver = options.driverOptions as { onPoolCreated(createdPool: typeof pool): void }
    return stubOrm(() => {
      driver.onPoolCreated(pool)
      return {}
    })
  })
  await getOrm()

  const releaseBorrowed = jest.fn()
  const borrowedClient = Object.assign(new EventEmitter(), { release: releaseBorrowed })
  pool.emit('connect', borrowedClient)
  pool.emit('acquire', borrowedClient)

  const disconnect = new Error('Database connection closed')
  borrowedClient.emit('error', disconnect)
  expect(releaseBorrowed).toHaveBeenCalledWith(disconnect)
  borrowedClient.release()
  expect(releaseBorrowed).toHaveBeenCalledTimes(1)

  const releaseIdle = jest.fn()
  const idleClient = Object.assign(new EventEmitter(), { release: releaseIdle })
  pool.emit('connect', idleClient)
  pool.emit('acquire', idleClient)
  pool.emit('release', undefined, idleClient)
  idleClient.emit('error', disconnect)
  expect(releaseIdle).not.toHaveBeenCalled()
})

describe('read replicas', () => {
  const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
  const runtimeGlobals = globalThis as unknown as Record<symbol, unknown>
  const savedEnv = { ...process.env }
  let savedRuntime: unknown

  type Descriptor = { id: string; purpose: string; tables: unknown; metadata?: () => unknown }
  type ReadyBehavior = (descriptor: Descriptor) => Promise<void>

  beforeEach(() => {
    savedRuntime = runtimeGlobals[runtimeKey]
    runtimeGlobals[runtimeKey] = undefined
    process.env.DATABASE_READ_URL = 'postgresql://app@replica-0.internal/mercato,postgresql://app@replica-1.internal/mercato'
  })

  afterEach(() => {
    runtimeGlobals[runtimeKey] = savedRuntime
    process.env = { ...savedEnv }
  })

  async function bootWithAdapter(options: {
    ready?: ReadyBehavior
    maintenance?: boolean
  } = {}) {
    const runtime = await import('../runtime')
    const descriptors: Descriptor[] = []
    runtime.registerDatabaseRuntimeAdapter({
      id: 'test-adapter', version: '1', configurationKey: 'test',
      configurePool: (pool, descriptor) => {
        descriptors.push(descriptor as Descriptor)
        return {
          ready: () => (options.ready ?? (async () => undefined))(descriptor as Descriptor),
          dispose: () => {
            if ((pool as { ended?: boolean }).ended !== true) throw new Error('[internal] Tenant boundary pool must drain and close before disposal')
          },
        }
      },
      run: (_context, callback) => callback(),
      currentContext: () => options.maintenance
        ? { kind: 'maintenance', tenantId: null, source: 'maintenance', operation: 'test' }
        : undefined,
    })
    const { MikroORM } = await import('@mikro-orm/core')
    const { ReplicaAwarePostgreSqlDriver, ReplicaHealth } = await import('../replica-driver')
    const { getOrm, registerOrmEntities } = await import('../mikro')
    registerOrmEntities([])
    const healths = [0, 1].map((index) => new ReplicaHealth(`replica:${index}`, 1_000, () => 0, async () => undefined))
    const replicaHooks: Array<(pool: unknown) => void> = []
    const replicaPools: Array<{ ended: boolean }> = []
    const replicaConnections = healths.map((health, index) => ({
      health,
      getClient: () => ({}),
      recycle: jest.fn(async () => {
        replicaPools[index].ended = true
        const pool = createPool()
        replicaPools[index] = pool
        replicaHooks[index](pool)
      }),
    }))
    const driver = Object.create(ReplicaAwarePostgreSqlDriver.prototype) as InstanceType<typeof ReplicaAwarePostgreSqlDriver>
    Object.defineProperty(driver, 'readReplicas', { value: () => replicaConnections })
    const createPool = () => {
      const pool = Object.assign(new EventEmitter(), { connect: jest.fn(), ended: false, totalCount: 0, idleCount: 0, waitingCount: 0 })
      return Object.assign(pool, { end: jest.fn(async () => { pool.ended = true }) })
    }
    const initialize = jest.spyOn(MikroORM, 'init').mockImplementation(async (rawOptions) => {
      const initOptions = rawOptions as unknown as {
        replicas?: Array<{ name: string; clientUrl: string; driverOptions: { onPoolCreated: (pool: unknown) => void; options?: string; max?: number; min?: number } }>
        driverOptions: { onPoolCreated: (pool: unknown) => void }
      }
      initOptions.driverOptions.onPoolCreated(createPool())
      for (const [index, replica] of (initOptions.replicas ?? []).entries()) {
        replicaHooks[index] = replica.driverOptions.onPoolCreated
        const pool = createPool()
        replicaPools[index] = pool
        replica.driverOptions.onPoolCreated(pool)
      }
      return {
        em: { getKysely: () => ({}), getConnection: () => ({ getClient: () => ({}) }) },
        driver,
        config: { get: () => 'public' },
        getMetadata: () => ({ getAll: () => new Map() }),
        close: jest.fn(async () => {
          for (const pool of replicaPools) pool.ended = true
        }),
      } as unknown as AppMikroORM
    })
    return { getOrm, initialize, descriptors, healths, replicaConnections, replicaPools }
  }

  test('the runtime ORM gets the replica-aware driver and one replica per URL with complete driver options', async () => {
    const { getOrm, initialize, descriptors } = await bootWithAdapter()
    await getOrm()
    const initOptions = initialize.mock.calls[0]?.[0] as unknown as {
      driver: { prototype: object }
      preferReadReplicas?: boolean
      replicas: Array<{ name: string; clientUrl: string; driverOptions: Record<string, unknown> }>
    }
    const { ReplicaAwarePostgreSqlDriver } = await import('../replica-driver')
    expect(initOptions.driver.prototype).toBeInstanceOf(ReplicaAwarePostgreSqlDriver)
    expect(initOptions.preferReadReplicas).toBe(true)
    expect(initOptions.replicas.map((replica) => replica.clientUrl)).toEqual([
      'postgresql://app@replica-0.internal/mercato',
      'postgresql://app@replica-1.internal/mercato',
    ])
    expect(initOptions.replicas[0].driverOptions).toEqual(expect.objectContaining({
      connectionTimeoutMillis: expect.any(Number),
      idle_in_transaction_session_timeout: expect.any(Number),
      min: 0,
      max: 20,
      options: expect.stringContaining('default_transaction_read_only=on'),
    }))
    expect(descriptors.map((descriptor) => [descriptor.id, descriptor.purpose, descriptor.tables])).toEqual([
      ['primary', 'runtime', 'primary'],
      ['replica:0', 'runtime', 'primary'],
      ['replica:1', 'runtime', 'primary'],
    ])
    expect(descriptors.every((descriptor) => typeof descriptor.metadata === 'function')).toBe(true)
  })

  test('a registered pool query observer also wraps runtime read-replica clients', async () => {
    const { registerPoolQueryObserver } = await import('../../observability/poolQueryObserver')
    const finished: Array<string | null> = []
    const dispose = registerPoolQueryObserver<null>({
      queryStarted: () => null,
      queryFinished: (_token, text) => { finished.push(text) },
    })
    try {
      const { getOrm, replicaPools } = await bootWithAdapter()
      await getOrm()
      expect(replicaPools).toHaveLength(2)
      for (const [index, pool] of replicaPools.entries()) {
        const query = jest.fn(async (_text: string) => ({ rows: [] }))
        const client = Object.assign(new EventEmitter(), { query })
        const emitter = pool as unknown as EventEmitter
        emitter.emit('connect', client)
        expect(client.query).not.toBe(query)
        await client.query(`select ${index}`)
      }
      expect(finished).toEqual(['select 0', 'select 1'])
    } finally {
      dispose()
    }
  })

  test('module replicas get their own pools after the shared ones, with module-scoped pool ids', async () => {
    process.env.DATABASE_READ_URL__CATALOG = 'postgresql://app@catalog-0.internal/mercato'
    const { getOrm, initialize, descriptors } = await bootWithAdapter()
    await getOrm()
    const initOptions = initialize.mock.calls[0]?.[0] as unknown as {
      driver: new (config: never) => unknown
      replicas: Array<{ name: string; clientUrl: string }>
    }
    expect(initOptions.replicas.map((replica) => [replica.name, replica.clientUrl])).toEqual([
      ['replica:0', 'postgresql://app@replica-0.internal/mercato'],
      ['replica:1', 'postgresql://app@replica-1.internal/mercato'],
      ['replica:catalog:0', 'postgresql://app@catalog-0.internal/mercato'],
    ])
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual(['primary', 'replica:0', 'replica:1', 'replica:catalog:0'])
  })

  test('the maintenance ORM never gets replicas', async () => {
    const { getOrm, initialize } = await bootWithAdapter({ maintenance: true })
    await getOrm()
    const initOptions = initialize.mock.calls[0]?.[0] as unknown as { replicas?: unknown; preferReadReplicas?: unknown; driver: unknown }
    const { PostgreSqlDriver } = await import('@mikro-orm/postgresql')
    expect(initOptions.replicas).toBeUndefined()
    expect(initOptions.preferReadReplicas).toBeUndefined()
    expect(initOptions.driver).toBe(PostgreSqlDriver)
  })

  test('without DATABASE_READ_URL the ORM is built exactly as before', async () => {
    delete process.env.DATABASE_READ_URL
    const { getOrm, initialize, descriptors } = await bootWithAdapter()
    await getOrm()
    const initOptions = initialize.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    const { PostgreSqlDriver } = await import('@mikro-orm/postgresql')
    expect(initOptions.driver).toBe(PostgreSqlDriver)
    expect('replicas' in initOptions).toBe(false)
    expect('preferReadReplicas' in initOptions).toBe(false)
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual(['primary'])
  })

  test('an unreachable replica does not fail boot and must re-verify before serving', async () => {
    const { getOrm, healths } = await bootWithAdapter({
      ready: async (descriptor) => {
        if (descriptor.id === 'replica:1') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
      },
    })
    await expect(getOrm()).resolves.toBeDefined()
    expect(healths[0].status).toBe('healthy')
    expect(healths[1].status).toBe('cooling')
  })

  test('a replica unreachable at boot is re-verified on a fresh pool before it serves again', async () => {
    let reachable = false
    const { getOrm, healths, replicaConnections, descriptors } = await bootWithAdapter({
      ready: async (descriptor) => {
        if (descriptor.id === 'replica:1' && !reachable) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
      },
    })
    await getOrm()
    expect(healths[1].status).toBe('cooling')
    reachable = true
    await healths[1].probe()
    expect(replicaConnections[1].recycle).toHaveBeenCalledTimes(1)
    expect(descriptors.filter((descriptor) => descriptor.id === 'replica:1')).toHaveLength(2)
    expect(healths[1].status).toBe('healthy')
  })

  test('a replica that fails readiness for a non-connection reason fails boot', async () => {
    const { getOrm } = await bootWithAdapter({
      ready: async (descriptor) => {
        if (descriptor.id === 'replica:0') throw new Error('[internal] Tenant boundary runtime role is not allowed to bypass RLS')
      },
    })
    await expect(getOrm()).rejects.toThrow('bypass RLS')
  })

  test('an invalid DATABASE_READ_URL stops startup', async () => {
    process.env.DATABASE_READ_URL = 'mysql://root:secret@replica/mercato'
    const { getOrm } = await bootWithAdapter()
    await expect(getOrm()).rejects.toThrow(/postgres/)
  })
})
