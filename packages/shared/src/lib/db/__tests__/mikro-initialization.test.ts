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
