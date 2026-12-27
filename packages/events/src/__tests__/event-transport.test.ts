const pgPoolQueryMock = jest.fn(async () => ({ rows: [] }))
const pgPoolEndMock = jest.fn(async () => undefined)
const pgClientConnectMock = jest.fn(async () => undefined)
const pgClientQueryMock = jest.fn(async () => ({ rows: [] }))
const pgClientEndMock = jest.fn(async () => undefined)
let pgClientNotificationHandler: ((message: { channel: string; payload?: string }) => void) | null = null

jest.mock('pg', () => ({
  Pool: jest.fn(() => ({
    on: jest.fn(),
    query: (...args: unknown[]) => pgPoolQueryMock(...args),
    end: () => pgPoolEndMock(),
  })),
  Client: jest.fn(() => ({
    on: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'notification') {
        pgClientNotificationHandler = listener as (message: { channel: string; payload?: string }) => void
      }
    }),
    removeAllListeners: jest.fn(),
    connect: () => pgClientConnectMock(),
    query: (...args: unknown[]) => pgClientQueryMock(...args),
    end: () => pgClientEndMock(),
  })),
}))

import { Client, Pool } from 'pg'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import {
  CROSS_PROCESS_EVENT_INSTANCE_ID,
  publishCrossProcessEvent,
  registerCrossProcessEventListener,
  waitForBrowserEventTransportReady,
} from '../bridge'
import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  EventTransportError,
  closeEventTransports,
  defineEventTransportRegistration,
  getBrowserEventTransportDiagnostics,
  getBrowserEventTransportState,
  initializeEventTransports,
  isDefaultPostgresEventTransportSelector,
  isExplicitBrowserEventTransportSelected,
  onBrowserEventTransportStateChange,
  reportBrowserEventTransportSubscriptionState,
  resetEventTransportRuntimeForTests,
  resolvePostgresEventTransport,
  setEventTransportManifestLoader,
  verifyEventTransportConformance,
  type EventTransportDefinition,
  type EventTransportRuntime,
  type EventTransportState,
} from '../transport'
import postgresEventTransportMetadata from '@open-mercato/event-transport-provider-postgres/package.json'
import { eventTransport as postgresEventTransport } from '@open-mercato/event-transport-provider-postgres'

createModuleEvents({
  moduleId: 'event_transport_unit_test',
  events: [
    { id: 'event_transport_unit_test.staff', label: 'Staff browser event', clientBroadcast: true },
    { id: 'event_transport_unit_test.portal', label: 'Portal browser event', portalBroadcast: true },
    { id: 'event_transport_unit_test.private', label: 'Private coordination event', crossProcessBroadcast: true },
  ] as const,
})

function createStubTransport(options: {
  id?: string
  packageName?: string
  edition?: 'oss' | 'enterprise'
  namespace?: string
  initialState?: EventTransportState
  publishImpl?: (serialized: string) => Promise<void>
} = {}) {
  const id = options.id ?? 'test/browser-transport'
  const packageName = options.packageName ?? '@test/event-transport-stub'
  const edition = options.edition ?? 'oss'
  const namespace = options.namespace ?? 'prod'
  const published: string[] = []
  let onMessageCb: ((serialized: string) => void | Promise<void>) | null = null
  let onStateChangeCb: ((state: EventTransportState, reasonCode?: string) => void) | null = null
  let currentState: EventTransportState = options.initialState ?? 'ready'
  const subscribeMock = jest.fn(async ({ onMessage, onStateChange }) => {
    onMessageCb = onMessage
    onStateChangeCb = onStateChange
    return {
      get state() {
        return currentState
      },
      unsubscribe: jest.fn(async () => {
        onMessageCb = null
        onStateChangeCb = null
      }),
    }
  })
  const closeMock = jest.fn(async () => undefined)
  const loadMock = jest.fn(async (): Promise<EventTransportDefinition> => ({
    id,
    packageName,
    contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
    packageVersion: '1.0.0',
    edition,
    createTransport: () => ({
      id,
      namespace,
      publish: async (serialized: string) => {
        if (options.publishImpl) {
          await options.publishImpl(serialized)
          return
        }
        published.push(serialized)
      },
      subscribe: subscribeMock,
      healthcheck: async () => ({ state: currentState }),
      close: closeMock,
    } satisfies EventTransportRuntime),
  }))

  const registration = defineEventTransportRegistration({
    packageMetadata: {
      name: packageName,
      version: '1.0.0',
      openMercato: {
        eventTransport: {
          contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
          id,
          edition,
        },
      },
    },
    load: loadMock,
  })

  return {
    registration,
    published,
    subscribeMock,
    closeMock,
    loadMock,
    emitIncoming: async (serialized: string) => {
      if (!onMessageCb) throw new Error('No active subscriber')
      await onMessageCb(serialized)
    },
    setState: (state: EventTransportState, reasonCode?: string) => {
      currentState = state
      onStateChangeCb?.(state, reasonCode)
    },
  }
}

describe('OSS browser event transport host seam', () => {
  const originalEnv = { ...process.env }

  beforeEach(async () => {
    jest.clearAllMocks()
    pgClientNotificationHandler = null
    process.env = {
      ...originalEnv,
      DATABASE_URL: 'postgres://localhost:5432/test',
    }
    delete process.env.OM_BROWSER_EVENT_TRANSPORT
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    await resetEventTransportRuntimeForTests()
  })

  afterEach(async () => {
    await resetEventTransportRuntimeForTests()
    process.env = { ...originalEnv }
  })

  it('reports a sanitized state listener failure and continues notifying listeners', async () => {
    await initializeEventTransports([])
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    const unsubscribe = onBrowserEventTransportStateChange(() => { throw new Error('private provider details') })
    const nextListener = jest.fn()
    const unsubscribeNext = onBrowserEventTransportStateChange(nextListener)
    try {
      reportBrowserEventTransportSubscriptionState('ready')
      expect(nextListener).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(new Error('Browser event transport state listener error'), {
        module: 'events', code: 'events.browser_transport_state_listener_failed',
      })
    } finally {
      unsubscribe()
      unsubscribeNext()
      unregister()
    }
  })

  it('defaults to ready PostgreSQL bridge when OM_BROWSER_EVENT_TRANSPORT is unset', async () => {
    await initializeEventTransports([])
    expect(getBrowserEventTransportState()).toBe('ready')
    expect(getBrowserEventTransportDiagnostics()).toEqual({
      mode: 'default',
      providerId: 'open-mercato/postgres',
      lane: 'browser',
      state: 'ready',
    })
    expect(await waitForBrowserEventTransportReady()).toBe(true)
  })

  it('fails closed on unregistered transport and never falls back to PostgreSQL', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = '@test/missing-transport'
    await expect(initializeEventTransports([])).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'not_registered',
    })
    expect(getBrowserEventTransportState()).toBe('unavailable')
    expect(getBrowserEventTransportDiagnostics().reasonCode).toBe('not_registered')

    await publishCrossProcessEvent('event_transport_unit_test.staff', { id: '1' }, { tenantId: 't1' })
    expect(pgPoolQueryMock).not.toHaveBeenCalled()
  })

  it('blocks enterprise transports before loading or evaluating settings when OM_ENABLE_ENTERPRISE_MODULES is not true', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = '@open-mercato/enterprise-event-transport-stub'
    const settingsSpy = jest.fn(() => ({ namespace: 'prod' }))
    const stub = createStubTransport({
      id: '@open-mercato/enterprise-event-transport-stub',
      packageName: '@open-mercato/enterprise-event-transport-stub',
      edition: 'enterprise',
    })
    stub.registration.settings = settingsSpy

    await expect(initializeEventTransports([stub.registration])).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
    expect(stub.loadMock).not.toHaveBeenCalled()
    expect(getBrowserEventTransportState()).toBe('unavailable')
  })

  it('requires a nonempty valid deployment namespace on explicit transport runtimes', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/bad-ns'
    const stub = createStubTransport({
      id: 'test/bad-ns',
      packageName: '@test/bad-ns',
      namespace: '   ',
    })

    await expect(initializeEventTransports([stub.registration])).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'invalid_configuration',
    })
    expect(getBrowserEventTransportState()).toBe('unavailable')
  })

  it('routes browser events exclusively through alternate transport and keeps private events on PostgreSQL', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/browser-transport'
    const stub = createStubTransport()
    await initializeEventTransports([stub.registration])

    // Publish browser staff + portal events -> alternate transport only, zero PG notifies
    await publishCrossProcessEvent('event_transport_unit_test.staff', { id: 'staff-1' }, { tenantId: 't1' })
    await publishCrossProcessEvent('event_transport_unit_test.portal', { id: 'portal-1' }, { tenantId: 't1' })
    expect(stub.published).toHaveLength(2)
    expect(pgPoolQueryMock).not.toHaveBeenCalled()

    // Publish private coordination event -> PostgreSQL only, zero alternate transport publishes
    await publishCrossProcessEvent('event_transport_unit_test.private', { documentId: 'doc-1' }, { tenantId: 't1' })
    expect(stub.published).toHaveLength(2)
    expect(pgPoolQueryMock).toHaveBeenCalledTimes(1)
    expect(pgPoolQueryMock.mock.calls[0]?.[0]).toBe('SELECT pg_notify($1, $2)')

    // Unknown/undeclared events never reach the alternate browser transport
    await publishCrossProcessEvent('event_transport_unit_test.unknown', { id: 'x' }, { tenantId: 't1' })
    expect(stub.published).toHaveLength(2)
    expect(pgPoolQueryMock).toHaveBeenCalledTimes(1)
  })

  it.each(['bootstrap', 'private-first'])('shares registered PostgreSQL settings with private coordination under NATS (%s)', async (mode) => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'open-mercato/nats'
    const nats = createStubTransport({ id: 'open-mercato/nats' })
    const channel = 'private_coordination'
    const connectionString = 'postgres://localhost:5432/coordination'
    const settings = jest.fn(() => ({ connectionString, channel, publisherPoolMax: 3 }))
    const load = jest.fn(async () => postgresEventTransport)
    const registrations = [nats.registration, defineEventTransportRegistration({
      packageMetadata: postgresEventTransportMetadata,
      load,
      settings,
    })]
    const manifest = jest.fn(async () => ({ eventTransportProviders: registrations }))
    if (mode === 'bootstrap') await initializeEventTransports(registrations)
    else setEventTransportManifestLoader(manifest)

    const received = jest.fn()
    const unsubscribe = registerCrossProcessEventListener(received, { lane: 'private' })
    try {
      await publishCrossProcessEvent('event_transport_unit_test.private', { documentId: 'written' }, { tenantId: 't1' })
      await new Promise((resolve) => setImmediate(resolve))
      expect(Client).toHaveBeenCalledWith(expect.objectContaining({ connectionString }))
      expect(Pool).toHaveBeenCalledWith(expect.objectContaining({ connectionString, max: 3 }))
      expect(pgPoolQueryMock).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', [channel, expect.any(String)])
      expect(nats.published).toHaveLength(0)
      expect(nats.loadMock).toHaveBeenCalledTimes(mode === 'bootstrap' ? 1 : 0)
      const remote = {
        event: 'event_transport_unit_test.private',
        payload: { documentId: 'remote' },
        options: { tenantId: 't1' },
        originPid: 99999,
        originInstanceId: 'other-replica',
      }
      pgClientNotificationHandler?.({ channel, payload: JSON.stringify(remote) })
      await new Promise((resolve) => setImmediate(resolve))
      expect(received).toHaveBeenCalledWith(remote)
      await resolvePostgresEventTransport()
      expect(manifest).toHaveBeenCalledTimes(mode === 'bootstrap' ? 0 : 1)
      expect(settings).toHaveBeenCalledTimes(1)
      expect(load).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      await closeEventTransports()
    }
    expect(pgPoolEndMock).toHaveBeenCalledTimes(1)
    expect(pgClientEndMock).toHaveBeenCalledTimes(1)
  })

  it('enforces receiver-side lane isolation, ignores PG browser envelopes when alternate is active, and notifies on state transitions', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/browser-transport'
    const stub = createStubTransport()
    await initializeEventTransports([stub.registration])

    const browserReceived: string[] = []
    const privateReceived: string[] = []
    const stateChanges: EventTransportState[] = []

    const unsubState = onBrowserEventTransportStateChange((state) => {
      stateChanges.push(state)
    })

    // Register browser-lane listener ONLY -> must NOT connect PG LISTEN client
    const unsubBrowser = registerCrossProcessEventListener(
      (envelope) => { browserReceived.push(envelope.event) },
      { lane: 'browser' },
    )
    expect(await waitForBrowserEventTransportReady()).toBe(true)
    expect(stub.subscribeMock).toHaveBeenCalledTimes(1)
    expect(pgClientConnectMock).not.toHaveBeenCalled()

    // Now register private-lane listener -> connects PG LISTEN client, does NOT re-subscribe browser transport
    const unsubPrivate = registerCrossProcessEventListener(
      (envelope) => { privateReceived.push(envelope.event) },
      { lane: 'private' },
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(stub.subscribeMock).toHaveBeenCalledTimes(1)
    expect(pgClientConnectMock).toHaveBeenCalledTimes(1)

    // Inject browser event on alternate transport -> delivered only to browser listener
    await stub.emitIncoming(JSON.stringify({
      event: 'event_transport_unit_test.staff',
      payload: { id: 's1' },
      options: { tenantId: 't1' },
      originPid: 99999,
      originInstanceId: 'other-replica',
    }))
    // Inject private event onto alternate transport (malicious/misrouted) -> dropped by host!
    await stub.emitIncoming(JSON.stringify({
      event: 'event_transport_unit_test.private',
      payload: { documentId: 'd1' },
      options: { tenantId: 't1' },
      originPid: 99999,
      originInstanceId: 'other-replica',
    }))
    expect(browserReceived).toEqual(['event_transport_unit_test.staff'])
    expect(privateReceived).toEqual([])

    // Transition browser transport to unavailable -> private PG channel keeps delivering, PG browser envelopes are still ignored!
    stub.setState('unavailable', 'broker_disconnected')
    expect(getBrowserEventTransportState()).toBe('unavailable')
    expect(stateChanges).toEqual(['ready', 'unavailable'])

    pgClientNotificationHandler?.({
      channel: 'om_event_bridge',
      payload: JSON.stringify({
        event: 'event_transport_unit_test.staff',
        payload: { id: 'pg-leaked-browser' },
        options: { tenantId: 't1' },
        originPid: 99999,
        originInstanceId: 'other-replica',
      }),
    })
    pgClientNotificationHandler?.({
      channel: 'om_event_bridge',
      payload: JSON.stringify({
        event: 'event_transport_unit_test.private',
        payload: { documentId: 'doc-revoked' },
        options: { tenantId: 't1' },
        originPid: 99999,
        originInstanceId: 'other-replica',
      }),
    })
    await new Promise((resolve) => setImmediate(resolve))

    expect(browserReceived).toEqual(['event_transport_unit_test.staff'])
    expect(privateReceived).toEqual(['event_transport_unit_test.private'])

    // Recover transport -> state returns to ready
    stub.setState('ready')
    expect(getBrowserEventTransportState()).toBe('ready')
    expect(stateChanges).toEqual(['ready', 'unavailable', 'ready'])

    unsubBrowser()
    unsubPrivate()
    unsubState()
    await closeEventTransports()
    expect(stub.closeMock).toHaveBeenCalledTimes(1)
  })

  it('discards a browser transport handle that finishes subscribing after shutdown', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/browser-transport'
    const stub = createStubTransport()
    const started = Promise.withResolvers<void>()
    const unsubscribed = Promise.withResolvers<void>()
    const unsubscribe = jest.fn(async () => { unsubscribed.resolve() })
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof stub.subscribeMock>>>()
    stub.subscribeMock.mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    await initializeEventTransports([stub.registration])
    const unregister = registerCrossProcessEventListener(jest.fn(), { lane: 'browser' })

    try {
      await started.promise
      await closeEventTransports()
      pending.resolve({ state: 'ready', unsubscribe })
      await unsubscribed.promise

      expect(stub.closeMock).toHaveBeenCalledTimes(1)
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(getBrowserEventTransportState()).toBe('unavailable')
    } finally {
      unregister()
    }
  })

  it('bounds publish failures on alternate transport without throwing or falling back to PostgreSQL', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/failing-pub'
    const stub = createStubTransport({
      id: 'test/failing-pub',
      packageName: '@test/failing-pub',
      publishImpl: async () => {
        throw new EventTransportError('publish_failed', 'broker timeout')
      },
    })
    await initializeEventTransports([stub.registration])

    await expect(
      publishCrossProcessEvent('event_transport_unit_test.staff', { id: 'x' }, { tenantId: 't1' }),
    ).resolves.toBeUndefined()
    expect(pgPoolQueryMock).not.toHaveBeenCalled()
    expect(CROSS_PROCESS_EVENT_INSTANCE_ID.length).toBeGreaterThan(0)
  })

  it('uses the registered default @open-mercato/event-transport-provider-postgres package and honors its settings when unset or explicitly selecting open-mercato/postgres', async () => {
    const registration = defineEventTransportRegistration({
      packageMetadata: postgresEventTransportMetadata,
      load: async () => postgresEventTransport,
      settings: () => ({ channel: 'custom_om_bridge' }),
    })

    expect(isDefaultPostgresEventTransportSelector(undefined)).toBe(true)
    expect(isDefaultPostgresEventTransportSelector('open-mercato/postgres')).toBe(true)
    expect(isDefaultPostgresEventTransportSelector('@open-mercato/event-transport-provider-postgres')).toBe(true)
    expect(isDefaultPostgresEventTransportSelector('open-mercato/nats')).toBe(false)

    process.env.OM_BROWSER_EVENT_TRANSPORT = 'open-mercato/postgres'
    expect(isExplicitBrowserEventTransportSelected()).toBe(false)
    await initializeEventTransports([registration])

    expect(getBrowserEventTransportDiagnostics()).toEqual({
      mode: 'default',
      providerId: 'open-mercato/postgres',
      lane: 'browser',
      state: 'ready',
    })

    await publishCrossProcessEvent('event_transport_unit_test.staff', { id: 'pg-custom-1' }, { tenantId: 't1' })
    expect(pgPoolQueryMock).toHaveBeenCalledWith(
      'SELECT pg_notify($1, $2)',
      ['custom_om_bridge', expect.any(String)],
    )
  })

  it('passes the shared v1 event transport conformance harness for @open-mercato/event-transport-provider-postgres', async () => {
    const result = await verifyEventTransportConformance({
      definition: postgresEventTransport,
      expectedId: 'open-mercato/postgres',
      expectedPackageName: '@open-mercato/event-transport-provider-postgres',
      expectedEdition: 'oss',
      createSettings: () => ({}),
      deliverMessage: (serialized) => {
        pgClientNotificationHandler?.({
          channel: 'om_event_bridge',
          payload: serialized,
        })
      },
    })

    expect(result).toEqual({
      providerId: 'open-mercato/postgres',
      packageName: '@open-mercato/event-transport-provider-postgres',
      namespace: 'postgres',
      roundTripVerified: true,
    })
  })

  it('EVT-04: clears cached initialization and manifest rejections on transient failure so retry recovers', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/transient-transport'
    let manifestAttempts = 0
    let createAttempts = 0
    const stub = createStubTransport({
      id: 'test/transient-transport',
      packageName: '@test/transient-transport',
    })
    const originalLoad = stub.registration.load
    stub.registration.load = async () => {
      const def = await originalLoad()
      return {
        ...def,
        createTransport: (opts) => {
          createAttempts += 1
          if (createAttempts === 1) {
            throw new EventTransportError('unavailable', 'broker still booting')
          }
          return def.createTransport(opts)
        },
      }
    }

    setEventTransportManifestLoader(async () => {
      manifestAttempts += 1
      if (manifestAttempts === 1) {
        throw new Error('transient manifest load failure')
      }
      return { eventTransportProviders: [stub.registration] }
    })

    // 1st attempt fails on manifest load -> must clear host.manifestPromise & host.initialization
    await expect(initializeEventTransports()).rejects.toMatchObject({ code: 'load_failed' })
    // 2nd attempt loads manifest, fails transiently in createTransport -> must clear host.initialization
    await expect(initializeEventTransports()).rejects.toMatchObject({ code: 'unavailable' })
    // 3rd attempt succeeds and recovers cleanly!
    await expect(initializeEventTransports()).resolves.toBeUndefined()
    expect(manifestAttempts).toBe(2)
    expect(createAttempts).toBe(2)

    const unsub = registerCrossProcessEventListener(jest.fn(), { lane: 'browser' })
    try {
      expect(await waitForBrowserEventTransportReady()).toBe(true)
      expect(getBrowserEventTransportState()).toBe('ready')
    } finally {
      unsub()
    }
  })

  it('EVT-04: retries transient browser transport subscription failures with bounded exponential backoff and recovers', async () => {
    jest.useFakeTimers()
    try {
      process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/backoff-transport'
      const stub = createStubTransport({
        id: 'test/backoff-transport',
        packageName: '@test/backoff-transport',
      })
      let subscribeAttempts = 0
      const baseSubscribe = stub.subscribeMock.getMockImplementation()!
      stub.subscribeMock.mockImplementation(async (args) => {
        subscribeAttempts += 1
        if (subscribeAttempts <= 2) {
          throw new EventTransportError('unavailable', 'broker booting')
        }
        return baseSubscribe(args)
      })
      await initializeEventTransports([stub.registration])

      const unsub = registerCrossProcessEventListener(jest.fn(), { lane: 'browser' })
      try {
        // Attempt 1 fails immediately -> schedules 2000ms retry
        await jest.advanceTimersByTimeAsync(0)
        expect(subscribeAttempts).toBe(1)
        expect(getBrowserEventTransportState()).toBe('unavailable')

        // Before 2000ms -> still 1 attempt
        await jest.advanceTimersByTimeAsync(1999)
        expect(subscribeAttempts).toBe(1)

        // At 2000ms -> Attempt 2 fails -> schedules 4000ms retry (exponential backoff)
        await jest.advanceTimersByTimeAsync(1)
        expect(subscribeAttempts).toBe(2)
        expect(getBrowserEventTransportState()).toBe('unavailable')

        // After only 2000ms more -> must NOT have retried yet (backoff is 4000ms)
        await jest.advanceTimersByTimeAsync(2000)
        expect(subscribeAttempts).toBe(2)

        // At +4000ms total -> Attempt 3 succeeds!
        await jest.advanceTimersByTimeAsync(2000)
        expect(subscribeAttempts).toBe(3)
        expect(getBrowserEventTransportState()).toBe('ready')
      } finally {
        unsub()
      }
    } finally {
      jest.useRealTimers()
    }
  })

  it('EVT-09: closes late-resolving browser transport when closeEventTransports races in-flight initialization or deadline times out', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/slow-init'
    const lateClose = jest.fn(async () => undefined)
    const initGate = Promise.withResolvers<EventTransportRuntime>()
    const started = Promise.withResolvers<void>()
    const registration = defineEventTransportRegistration({
      packageMetadata: {
        name: '@test/slow-init',
        version: '1.0.0',
        openMercato: {
          eventTransport: {
            contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
            id: 'test/slow-init',
            edition: 'oss',
          },
        },
      },
      load: async () => ({
        id: 'test/slow-init',
        packageName: '@test/slow-init',
        contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
        packageVersion: '1.0.0',
        edition: 'oss',
        createTransport: () => {
          started.resolve()
          return initGate.promise
        },
      }),
    })

    const initPromise = initializeEventTransports([registration], { timeoutMs: 5_000 })
    await started.promise

    const closePromise = closeEventTransports()
    initGate.resolve({
      id: 'test/slow-init',
      namespace: 'prod',
      publish: async () => undefined,
      subscribe: async () => ({ state: 'ready', unsubscribe: async () => undefined }),
      healthcheck: async () => ({ state: 'ready' }),
      close: lateClose,
    })

    await expect(initPromise).rejects.toMatchObject({ code: 'unavailable' })
    await closePromise
    expect(lateClose).toHaveBeenCalledTimes(1)
    expect(getBrowserEventTransportState()).toBe('unavailable')
  })

  it('EVT-09: closes a timed-out createTransport runtime when it resolves after deadline', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/timeout-leak'
    const lateClose = jest.fn(async () => undefined)
    const gate = Promise.withResolvers<EventTransportRuntime>()
    const registration = defineEventTransportRegistration({
      packageMetadata: {
        name: '@test/timeout-leak',
        version: '1.0.0',
        openMercato: {
          eventTransport: {
            contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
            id: 'test/timeout-leak',
            edition: 'oss',
          },
        },
      },
      load: async () => ({
        id: 'test/timeout-leak',
        packageName: '@test/timeout-leak',
        contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
        packageVersion: '1.0.0',
        edition: 'oss',
        createTransport: () => gate.promise,
      }),
    })

    await expect(initializeEventTransports([registration], { timeoutMs: 20 })).rejects.toMatchObject({ code: 'timeout' })
    gate.resolve({
      id: 'test/timeout-leak',
      namespace: 'prod',
      publish: async () => undefined,
      subscribe: async () => ({ state: 'ready', unsubscribe: async () => undefined }),
      healthcheck: async () => ({ state: 'ready' }),
      close: lateClose,
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(lateClose).toHaveBeenCalledTimes(1)
  })

  it('EVT-09 & EVT-12: retries PostgreSQL cross-process listener init failures with backoff and reports telemetry', async () => {
    jest.useFakeTimers()
    const report = jest.fn()
    const unregisterTelemetry = registerTelemetryErrorReporter(report)
    const pgSubscribe = jest.fn()
      .mockRejectedValueOnce(new Error('pg init failed'))
      .mockResolvedValueOnce({ state: 'ready', unsubscribe: jest.fn(async () => undefined) })
    setEventTransportManifestLoader(async () => ({
      eventTransportProviders: [
        defineEventTransportRegistration({
          packageMetadata: postgresEventTransportMetadata,
          load: async () => ({
            ...postgresEventTransport,
            createTransport: () => ({
              id: 'open-mercato/postgres',
              namespace: 'postgres',
              publish: async () => undefined,
              subscribe: pgSubscribe,
              healthcheck: async () => ({ state: 'ready' }),
              close: async () => undefined,
            }),
          }),
        }),
      ],
    }))
    const unsub = registerCrossProcessEventListener(jest.fn(), { lane: 'private' })
    try {
      await jest.advanceTimersByTimeAsync(0)
      expect(pgSubscribe).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(
        new Error('Cross-process event bridge listener failed'),
        { module: 'events', code: 'events.postgres_listener_init_failed' },
      )

      // Retries after 2000ms backoff and recovers
      await jest.advanceTimersByTimeAsync(2000)
      expect(pgSubscribe).toHaveBeenCalledTimes(2)
    } finally {
      unsub()
      unregisterTelemetry()
      jest.useRealTimers()
    }
  })
})
