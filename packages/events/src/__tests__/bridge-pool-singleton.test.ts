import { EventEmitter } from 'node:events'

const BRIDGE_STATE_KEY = Symbol.for('@open-mercato/events.bridgeState')

describe('cross-process event bridge globalThis singleton pool and listener', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  const globalStore = globalThis as unknown as Record<symbol, unknown>

  const createdPools: Array<{
    options: Record<string, unknown>
    pool: EventEmitter & { query: jest.Mock; end: jest.Mock }
  }> = []
  const createdClients: Array<{
    options: Record<string, unknown>
    client: EventEmitter & { connect: jest.Mock; query: jest.Mock; end: jest.Mock }
  }> = []
  const warnMock = jest.fn()

  beforeEach(() => {
    jest.resetModules()
    delete globalStore[BRIDGE_STATE_KEY]
    createdPools.length = 0
    createdClients.length = 0
    warnMock.mockClear()
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/mercato'

    jest.doMock('pg', () => ({
      Pool: jest.fn((options: Record<string, unknown>) => {
        const pool = Object.assign(new EventEmitter(), {
          query: jest.fn(async () => undefined),
          end: jest.fn(async () => undefined),
        })
        createdPools.push({ options, pool })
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

  afterEach(() => {
    delete globalStore[BRIDGE_STATE_KEY]
    jest.dontMock('pg')
    jest.dontMock('@open-mercato/shared/lib/db/ssl')
    jest.dontMock('@open-mercato/shared/lib/logger')
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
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
})
