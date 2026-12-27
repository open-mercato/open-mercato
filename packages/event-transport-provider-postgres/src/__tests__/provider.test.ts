import { EventEmitter } from 'node:events'

const createdPools: Array<{
  options: Record<string, unknown>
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
  client: EventEmitter & {
    connect: jest.Mock
    query: jest.Mock
    end: jest.Mock
  }
}> = []

jest.mock('pg', () => ({
  Pool: jest.fn((options: Record<string, unknown>) => {
    const pool = Object.assign(new EventEmitter(), {
      connect: jest.fn(async () => ({ query: jest.fn(), release: jest.fn() })),
      query: jest.fn(async () => ({ rows: [] })),
      end: jest.fn(async () => {
        pool.ended = true
      }),
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      options,
      ended: false,
    })
    createdPools.push({ options, pool })
    return pool
  }),
  Client: jest.fn((options: Record<string, unknown>) => {
    const client = Object.assign(new EventEmitter(), {
      connect: jest.fn(async () => undefined),
      query: jest.fn(async () => ({ rows: [] })),
      end: jest.fn(async () => undefined),
    })
    createdClients.push({ options, client })
    return client
  }),
}))

jest.mock('@open-mercato/shared/lib/db/ssl', () => ({
  getSslConfig: jest.fn(() => null),
}))

import pkg from '../../package.json'
import {
  POSTGRES_EVENT_TRANSPORT_ID,
  POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME,
  createPostgresEventTransport,
  eventTransport,
  parsePostgresEventTransportSettings,
  stripPostgresSslQueryParams,
} from '../index'

describe('@open-mercato/event-transport-provider-postgres', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  const originalTimeZone = process.env.OM_DB_DEFAULT_TIMEZONE

  beforeEach(() => {
    process.env.OM_DB_DEFAULT_TIMEZONE = 'Europe/Warsaw'
    jest.clearAllMocks()
    createdPools.length = 0
    createdClients.length = 0
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/mercato?sslmode=require'
  })

  afterEach(() => {
    if (originalTimeZone === undefined) delete process.env.OM_DB_DEFAULT_TIMEZONE
    else process.env.OM_DB_DEFAULT_TIMEZONE = originalTimeZone
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
  })

  it('exposes contract v1 metadata matching package.json', () => {
    expect(eventTransport.id).toBe(POSTGRES_EVENT_TRANSPORT_ID)
    expect(eventTransport.packageName).toBe(POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME)
    expect(eventTransport.contractVersion).toBe(1)
    expect(eventTransport.packageVersion).toBe(pkg.version)
    expect(eventTransport.edition).toBe('oss')
    expect(pkg.openMercato.eventTransport).toEqual({
      contractVersion: 1,
      id: POSTGRES_EVENT_TRANSPORT_ID,
      edition: 'oss',
    })
  })

  it('validates settings strictly and rejects invalid channels or unknown keys', () => {
    expect(parsePostgresEventTransportSettings(undefined)).toEqual({
      channel: 'om_event_bridge',
      namespace: 'postgres',
      publisherPoolMax: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      reconnectDelayMs: 1_000,
    })

    expect(() => parsePostgresEventTransportSettings({ channel: 'om_event_bridge; DROP TABLE users;' }))
      .toThrow(/Invalid PostgreSQL event transport settings/)
    expect(() => parsePostgresEventTransportSettings({ unknownKey: true }))
      .toThrow(/Invalid PostgreSQL event transport settings/)
    expect(() => parsePostgresEventTransportSettings('not-an-object'))
      .toThrow(/settings must be an object/)
  })

  it('strips SSL query params from PostgreSQL URLs', () => {
    expect(
      stripPostgresSslQueryParams('postgres://u:p@db.internal:5432/app?sslmode=require&sslrootcert=/ca.pem&application_name=om'),
    ).toBe('postgres://u:p@db.internal:5432/app?application_name=om')
  })

  it('publishes serialized envelopes via pg_notify using a bounded pool', async () => {
    const transport = createPostgresEventTransport()
    await transport.publish('{"event":"example.todo.created"}')

    expect(createdPools).toHaveLength(1)
    expect(createdPools[0].options).toEqual({
      options: '-c TimeZone=Europe/Warsaw',
      connectionString: 'postgres://postgres:postgres@localhost:5432/mercato',
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    })
    expect(createdPools[0].pool.query).toHaveBeenCalledWith(
      'SELECT pg_notify($1, $2)',
      ['om_event_bridge', '{"event":"example.todo.created"}'],
    )
    await transport.close()
    expect(createdPools[0].pool.end).toHaveBeenCalledTimes(1)
  })

  it.each(['om_event_bridge', 'MyEvents'])('subscribes and reconnects on the exact channel %s', async (channel) => {
    jest.useFakeTimers()
    try {
      const transport = createPostgresEventTransport({ channel, reconnectDelayMs: 100 })
      const received: string[] = []
      const states: Array<{ state: string; reason?: string }> = []

      const handle = await transport.subscribe({
        onMessage: (msg) => {
          received.push(msg)
        },
        onStateChange: (state, reason) => {
          states.push({ state, reason })
        },
      })

      expect(handle.state).toBe('ready')
      expect(states).toEqual([{ state: 'ready', reason: undefined }])
      expect(createdClients).toHaveLength(1)
      expect(createdClients[0].options.options).toBe('-c TimeZone=Europe/Warsaw')
      expect(createdClients[0].client.query).toHaveBeenCalledWith(`LISTEN "${channel}"`)

      createdClients[0].client.emit('notification', {
        channel,
        payload: '{"event":"example.todo.updated"}',
      })
      createdClients[0].client.emit('notification', {
        channel: 'other_channel',
        payload: '{"event":"ignored"}',
      })
      expect(received).toEqual(['{"event":"example.todo.updated"}'])

      // Simulate drop -> unavailable -> reconnect -> ready
      createdClients[0].client.emit('error', new Error('connection reset'))
      await Promise.resolve()
      expect(handle.state).toBe('unavailable')
      expect(states[states.length - 1]).toEqual({ state: 'unavailable', reason: 'postgres_disconnected' })

      await jest.advanceTimersByTimeAsync(100)
      expect(createdClients).toHaveLength(2)
      expect(handle.state).toBe('ready')
      expect(states[states.length - 1]).toEqual({ state: 'ready', reason: undefined })

      await handle.unsubscribe()
      expect(handle.state).toBe('unavailable')
      expect(createdClients[1].client.end).toHaveBeenCalledTimes(1)
      await transport.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it('reports healthcheck states and rejects operations after close', async () => {
    const transport = createPostgresEventTransport()
    await expect(transport.healthcheck()).resolves.toEqual({ state: 'ready' })

    createdPools[0].pool.query.mockRejectedValueOnce(new Error('db down'))
    await expect(transport.healthcheck()).resolves.toEqual({
      state: 'unavailable',
      reasonCode: 'postgres_unavailable',
    })

    await transport.close()
    await expect(transport.healthcheck()).resolves.toEqual({
      state: 'unavailable',
      reasonCode: 'closed',
    })
    await expect(transport.publish('{}')).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'unavailable',
    })
  })

  it('degrades gracefully when DATABASE_URL is absent', async () => {
    delete process.env.DATABASE_URL
    const transport = createPostgresEventTransport()
    await expect(transport.publish('{}')).resolves.toBeUndefined()
    expect(createdPools).toHaveLength(0)
    await expect(transport.healthcheck()).resolves.toEqual({
      state: 'unavailable',
      reasonCode: 'missing_database_url',
    })
    await transport.close()
  })

  it('reads OM_DB_DEFAULT_TIMEZONE from explicit env and omits options when unset', async () => {
    const withCustomEnv = createPostgresEventTransport(undefined, {
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/mercato',
      OM_DB_DEFAULT_TIMEZONE: 'America/New_York',
    })
    await withCustomEnv.publish('{}')
    const customHandle = await withCustomEnv.subscribe({
      onMessage: () => undefined,
      onStateChange: () => undefined,
    })
    expect(createdPools[0].options).toMatchObject({ options: '-c TimeZone=America/New_York' })
    expect(createdClients[0].options).toMatchObject({ options: '-c TimeZone=America/New_York' })
    await customHandle.unsubscribe()
    await withCustomEnv.close()

    const withoutTimeZone = createPostgresEventTransport(undefined, {
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/mercato',
    })
    await withoutTimeZone.publish('{}')
    const unsetHandle = await withoutTimeZone.subscribe({
      onMessage: () => undefined,
      onStateChange: () => undefined,
    })
    expect(createdPools[1].options).not.toHaveProperty('options')
    expect(createdClients[1].options).not.toHaveProperty('options')
    await unsetHandle.unsubscribe()
    await withoutTimeZone.close()
  })

  it('EVT-09: enforces publish timeoutMs and mid-flight AbortSignal', async () => {
    const transport = createPostgresEventTransport()
    // Prime pool once, then make query hang.
    await transport.publish('{}')
    createdPools[0].pool.query.mockImplementation(() => new Promise(() => {}))

    await expect(transport.publish('{}', { timeoutMs: 25 })).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'timeout',
    })

    const controller = new AbortController()
    const abortPromise = transport.publish('{}', { signal: controller.signal })
    controller.abort()
    await expect(abortPromise).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'timeout',
    })

    await transport.close()
  })

  it('EVT-09: healthcheck reports subscription_unavailable when active LISTEN subscription is disconnected', async () => {
    const transport = createPostgresEventTransport({ reconnectDelayMs: 60_000 })
    const handle = await transport.subscribe({
      onMessage: () => undefined,
      onStateChange: () => undefined,
    })
    await expect(transport.healthcheck()).resolves.toEqual({ state: 'ready' })

    // Drop the LISTEN client; even though publisherPool SELECT 1 would succeed,
    // healthcheck must report unavailable while the active subscription is down.
    createdClients[0].client.emit('error', new Error('socket closed'))
    await Promise.resolve()

    await expect(transport.healthcheck()).resolves.toEqual({
      state: 'unavailable',
      reasonCode: 'subscription_unavailable',
    })

    await handle.unsubscribe()
    await transport.close()
  })

  it('EVT-09: unsubscribe awaits an in-flight reconnect before resolving and closes the client', async () => {
    jest.useFakeTimers()
    try {
      const transport = createPostgresEventTransport({ reconnectDelayMs: 50 })
      const handle = await transport.subscribe({
        onMessage: () => undefined,
        onStateChange: () => undefined,
      })

      let resolveConnect!: () => void
      const connectGate = new Promise<void>((resolve) => { resolveConnect = resolve })
      const pgMod = jest.requireMock('pg') as { Client: jest.Mock }
      pgMod.Client.mockImplementationOnce((options: Record<string, unknown>) => {
        const client = Object.assign(new EventEmitter(), {
          connect: jest.fn(() => connectGate),
          query: jest.fn(async () => ({ rows: [] })),
          end: jest.fn(async () => undefined),
        })
        createdClients.push({ options, client })
        return client
      })

      // Trigger disconnect -> reconnect starts with blocked connect()
      createdClients[0].client.emit('error', new Error('dropped'))
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(50)
      expect(createdClients).toHaveLength(2)

      let unsubscribedDone = false
      const unsubPromise = handle.unsubscribe().then(() => { unsubscribedDone = true })
      await Promise.resolve()
      // Must NOT resolve while the second client's connect() is still in flight.
      expect(unsubscribedDone).toBe(false)

      resolveConnect()
      await unsubPromise
      expect(unsubscribedDone).toBe(true)
      expect(createdClients[1].client.end).toHaveBeenCalledTimes(1)
      await transport.close()
    } finally {
      jest.useRealTimers()
    }
  })
})
