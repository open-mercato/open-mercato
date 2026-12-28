const pgPoolQueryMock = jest.fn(async () => ({ rows: [] }))
const pgPoolEndMock = jest.fn(async () => undefined)

jest.mock('pg', () => ({
  Pool: jest.fn(() => ({
    on: jest.fn(),
    query: (...args: unknown[]) => pgPoolQueryMock(...args),
    end: () => pgPoolEndMock(),
  })),
  Client: jest.fn(() => ({
    on: jest.fn(),
    removeAllListeners: jest.fn(),
    connect: jest.fn(async () => undefined),
    query: jest.fn(async () => ({ rows: [] })),
    end: jest.fn(async () => undefined),
  })),
}))

import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  defineEventTransportRegistration,
  resetEventTransportRuntimeForTests,
  setEventTransportRegistrations,
} from '../../../transport'
import cliCommands, { collectEventTransportStatus } from '../cli'

describe('events CLI transport-status', () => {
  const originalEnv = { ...process.env }

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      DATABASE_URL: 'postgres://secret-user:secret-pass@db.internal:5432/mercato',
    }
    delete process.env.OM_BROWSER_EVENT_TRANSPORT
    await resetEventTransportRuntimeForTests()
  })

  afterEach(async () => {
    await resetEventTransportRuntimeForTests()
    process.env = { ...originalEnv }
  })

  it('reports sanitized default PostgreSQL status without leaking URLs or credentials', async () => {
    const report = await collectEventTransportStatus()
    expect(report).toEqual({
      mode: 'default',
      providerId: 'open-mercato/postgres',
      lane: 'browser',
      state: 'ready',
      namespace: 'postgres',
      privateLane: {
        providerId: 'open-mercato/postgres',
        state: 'ready',
      },
    })
    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain('secret-user')
    expect(serialized).not.toContain('secret-pass')
    expect(serialized).not.toContain('db.internal')
  })

  it('reports explicit alternate transport status independently of PostgreSQL private lane', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/nats-stub'
    setEventTransportRegistrations([
      defineEventTransportRegistration({
        packageMetadata: {
          name: '@test/nats-stub',
          version: '1.0.0',
          openMercato: {
            eventTransport: {
              contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
              id: 'test/nats-stub',
              edition: 'oss',
            },
          },
        },
        load: async () => ({
          id: 'test/nats-stub',
          packageName: '@test/nats-stub',
          contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
          packageVersion: '1.0.0',
          edition: 'oss',
          createTransport: () => ({
            id: 'test/nats-stub',
            namespace: 'staging',
            publish: async () => undefined,
            subscribe: async () => ({ state: 'ready', unsubscribe: async () => undefined }),
            healthcheck: async () => ({ state: 'unavailable', reasonCode: 'broker_disconnected' }),
            close: async () => undefined,
          }),
        }),
      }),
    ])

    const report = await collectEventTransportStatus()
    expect(report).toEqual({
      mode: 'explicit',
      providerId: 'test/nats-stub',
      lane: 'browser',
      state: 'unavailable',
      reasonCode: 'broker_disconnected',
      namespace: 'staging',
      privateLane: {
        providerId: 'open-mercato/postgres',
        state: 'ready',
      },
    })
  })

  it('prints JSON output and sets exitCode=1 when selected transport is unavailable', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/missing'
    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const previousExitCode = process.exitCode
    try {
      const cmd = cliCommands.find((entry) => entry.command === 'transport-status')
      expect(cmd).toBeDefined()
      await cmd!.run(['--json'])
      const output = writeSpy.mock.calls.map((call) => String(call[0])).join('')
      const parsed = JSON.parse(output)
      expect(parsed.providerId).toBe('test/missing')
      expect(parsed.state).toBe('unavailable')
      expect(parsed.reasonCode).toBe('not_registered')
      expect(parsed.privateLane.state).toBe('ready')
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('EVT-13: sets exitCode=1 when explicit browser transport is ready but PostgreSQL private lane is unavailable', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/nats-ready'
    pgPoolQueryMock.mockRejectedValueOnce(new Error('pg down'))
    setEventTransportRegistrations([
      defineEventTransportRegistration({
        packageMetadata: {
          name: '@test/nats-ready',
          version: '1.0.0',
          openMercato: {
            eventTransport: {
              contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
              id: 'test/nats-ready',
              edition: 'oss',
            },
          },
        },
        load: async () => ({
          id: 'test/nats-ready',
          packageName: '@test/nats-ready',
          contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
          packageVersion: '1.0.0',
          edition: 'oss',
          createTransport: () => ({
            id: 'test/nats-ready',
            namespace: 'prod',
            publish: async () => undefined,
            subscribe: async () => ({ state: 'ready', unsubscribe: async () => undefined }),
            healthcheck: async () => ({ state: 'ready' }),
            close: async () => undefined,
          }),
        }),
      }),
    ])

    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const previousExitCode = process.exitCode
    try {
      process.exitCode = 0
      const cmd = cliCommands.find((entry) => entry.command === 'transport-status')
      await cmd!.run(['--json'])
      const jsonChunk = writeSpy.mock.calls
        .map((call) => String(call[0]))
        .find((chunk) => chunk.trimStart().startsWith('{'))
      expect(jsonChunk).toBeDefined()
      const parsed = JSON.parse(jsonChunk!)
      expect(parsed.state).toBe('ready')
      expect(parsed.privateLane.state).toBe('unavailable')
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })
})
