import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { QueueDriverRuntime, QueuePreparedRoute, QueueProviderRegistration } from '@open-mercato/queue/driver'
import {
  enableDeferredShutdown,
  resetDeferredShutdownForTests,
  runDeferredShutdownHooks,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'

const PACKAGE_NAME = '@example/events-driver'
const QUEUE_HOST_KEY = Symbol.for('@open-mercato/queue/driver-runtime/v1')
const ROUTED_ACTIVE_KEY = '__openMercatoEventsRoutedProducerActive__'
const ROUTED_FLUSH_KEY = '__openMercatoEventsRoutedProducerFlushPromise__'
const BROADCAST_SHUTDOWN_KEY = '__openMercatoBroadcastCoalescerShutdown__'

function createGuaranteedDriverFixture() {
  const published: Array<{ route: QueuePreparedRoute; payload: string }> = []
  const close = jest.fn(async () => {})
  const driver: QueueDriverRuntime = {
    publish: jest.fn(async (route, payload) => {
      published.push({ route, payload })
    }),
    startConsumer: jest.fn(async () => ({
      close: async () => {},
      stopped: new Promise<void>(() => {}),
    })),
    close,
  }
  const registration: QueueProviderRegistration = {
    packageMetadata: {
      name: PACKAGE_NAME,
      version: '1.0.0',
      openMercato: { queueDriver: { contractVersion: 1, edition: 'oss' } },
    },
    load: async () => ({
      contractVersion: 1,
      packageVersion: '1.0.0',
      edition: 'oss',
      prepareRoute: ({ settings }) => {
        const value = settings as { source: string; dlq: string }
        return {
          settings,
          sourceIdentity: value.source,
          deadLetterIdentity: value.dlq,
          capabilities: {
            maxPayloadBytes: 65_536,
            maxDelayMs: 0,
            leaseRenewal: false,
            abandonment: false,
            deadLetter: 'guaranteed',
            deadLetterRetentionMs: 604_800_000,
            statusMetrics: ['ready', 'deadLetterReady'],
          },
        }
      },
      createDriver: async () => driver,
    }),
  }
  return { registration, driver, published, close }
}

describe('EventBus external events queue routing (Phase 2)', () => {
  const origCwd = process.cwd()
  const origStrategy = process.env.QUEUE_STRATEGY
  const origRoutes = process.env.QUEUE_ROUTES
  const origSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  let tmpDir: string

  function restoreEnv(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  async function loadModules() {
    const queueDriver = await import('@open-mercato/queue/driver')
    const queueRuntime = await import('@open-mercato/queue/driver-runtime')
    const eventsMod = await import('@open-mercato/events/index')
    return { queueDriver, queueRuntime, eventsMod }
  }

  beforeEach(() => {
    jest.resetModules()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'events-ext-routing-'))
    process.chdir(tmpDir)
    Reflect.deleteProperty(globalThis, QUEUE_HOST_KEY)
    resetDeferredShutdownForTests()
    delete (globalThis as Record<string, unknown>)[ROUTED_ACTIVE_KEY]
    delete (globalThis as Record<string, unknown>)[ROUTED_FLUSH_KEY]
    delete (globalThis as Record<string, unknown>)[BROADCAST_SHUTDOWN_KEY]
    delete process.env.QUEUE_STRATEGY
    delete process.env.QUEUE_ROUTES
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
  })

  afterEach(() => {
    process.chdir(origCwd)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    Reflect.deleteProperty(globalThis, QUEUE_HOST_KEY)
    resetDeferredShutdownForTests()
    delete (globalThis as Record<string, unknown>)[ROUTED_ACTIVE_KEY]
    delete (globalThis as Record<string, unknown>)[ROUTED_FLUSH_KEY]
    delete (globalThis as Record<string, unknown>)[BROADCAST_SHUTDOWN_KEY]
    restoreEnv('QUEUE_STRATEGY', origStrategy)
    restoreEnv('QUEUE_ROUTES', origRoutes)
    restoreEnv('OM_EVENTS_SINGLE_DELIVERY', origSingleDelivery)
  })

  it('routes persistent emits through createRoutedQueueProducer when events is selected and opts.queueStrategy is omitted', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const inlineCalls: string[] = []
    const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'ephemeral-sub', event: 'customers.person.created', persistent: false, handler: () => { inlineCalls.push('ephemeral') } },
      { id: 'persistent-sub', event: 'customers.person.created', persistent: true, handler: () => { inlineCalls.push('persistent') } },
      { id: 'wildcard-persistent', event: '*', persistent: true, handler: () => { inlineCalls.push('wildcard') } },
    ])

    await bus.emit(
      'customers.person.created',
      { id: 'p-1' },
      { persistent: true, tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' },
    )

    expect(inlineCalls).toEqual(['ephemeral'])
    expect(fixture.published).toHaveLength(1)
    const envelope = JSON.parse(fixture.published[0]!.payload) as {
      queueName: string
      payload: {
        event: string
        payload: { id: string }
        options: { tenantId: string; organizationId: string }
        persistentDeliveredInline: boolean
      }
    }
    expect(envelope.queueName).toBe('events')
    expect(envelope.payload).toMatchObject({
      event: 'customers.person.created',
      payload: { id: 'p-1' },
      options: {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
      },
      persistentDeliveredInline: false,
    })

    const seen: Array<{ id: string; tenantId: string | null; organizationId: string | null }> = []
    const workerBus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
    workerBus.registerModuleSubscribers([
      {
        id: 'exact',
        event: 'customers.person.created',
        persistent: true,
        handler: (_p, ctx) => { seen.push({ id: 'exact', tenantId: ctx.tenantId ?? null, organizationId: ctx.organizationId ?? null }) },
      },
      {
        id: 'wildcard',
        event: '*',
        persistent: true,
        handler: (_p, ctx) => { seen.push({ id: 'wildcard', tenantId: ctx.tenantId ?? null, organizationId: ctx.organizationId ?? null }) },
      },
    ])
    const results = await workerBus.dispatchQueued!(
      envelope.payload.event,
      envelope.payload.payload,
      envelope.payload.options,
    )
    expect(results.every((r) => r.ok)).toBe(true)
    expect(seen).toEqual([
      { id: 'exact', tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' },
      { id: 'wildcard', tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' },
    ])
  })

  it('fails closed on clearQueue() with QueueDriverError(unsupported_operation) when externally routed', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueDriver, queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
    await expect(bus.clearQueue()).rejects.toMatchObject({
      name: 'QueueDriverError',
      code: 'unsupported_operation',
      message: expect.stringContaining('events'),
    })
    try {
      await bus.clearQueue()
    } catch (err) {
      expect(err).toBeInstanceOf(queueDriver.QueueDriverError)
    }
  })

  it('preserves explicit opts.queueStrategy override and bypasses external routing', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never, queueStrategy: 'local' })
    await bus.emit('demo.local.override', { ok: true }, { persistent: true })

    expect(fixture.published).toHaveLength(0)
    await expect(bus.clearQueue()).resolves.toEqual(expect.objectContaining({ removed: expect.any(Number) }))
  })

  it('keeps unrouted events on the configured stock baseline even when another queue is routed', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { 'example-todos-bulk-complete': { source: 'om.todos.work', dlq: 'om.todos.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
    await bus.emit('demo.unrouted.event', { ok: true }, { persistent: true })

    expect(fixture.published).toHaveLength(0)
    await expect(bus.clearQueue()).resolves.toEqual(expect.objectContaining({ removed: expect.any(Number) }))
  })

  it('flushes routed queue providers on SIGTERM in CLI mode without swallowing the signal', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const closeGate = Promise.withResolvers<void>()
    const fixture = createGuaranteedDriverFixture()
    fixture.close.mockImplementation(async () => {
      await closeGate.promise
    })
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const initialSigterm = process.listenerCount('SIGTERM')
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
      await bus.emit('demo.cli.flush', { step: 1 }, { persistent: true })

      const added = process.listeners('SIGTERM').slice(initialSigterm) as Array<() => void>
      for (const listener of added) process.off('SIGTERM', listener)
      for (const listener of added) listener()

      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(fixture.close).toHaveBeenCalledTimes(1)
      expect(killSpy).not.toHaveBeenCalled()

      closeGate.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await new Promise<void>((resolve) => setImmediate(resolve))

      if (initialSigterm === 0) {
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGTERM')
      }
    } finally {
      killSpy.mockRestore()
    }
  })

  it('defers closing routed queue providers while deferred shutdown mode is active', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    enableDeferredShutdown()
    const bus = eventsMod.createEventBus({ resolve: ((name: string) => name) as never })
    await bus.emit('demo.worker.emit', { step: 1 }, { persistent: true })

    expect(fixture.close).not.toHaveBeenCalled()
    await runDeferredShutdownHooks()
    expect(fixture.close).toHaveBeenCalledTimes(1)
  })

  it('EVT-02: routes scoped factory persistent emits and retries externally when queueStrategy is omitted (bootstrap pattern)', async () => {
    process.env.QUEUE_STRATEGY = `npm:${PACKAGE_NAME}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { source: 'om.events.work', dlq: 'om.events.dlt' } },
    })
    const { queueRuntime, eventsMod } = await loadModules()
    const fixture = createGuaranteedDriverFixture()
    await queueRuntime.initializeQueueProviders([fixture.registration])

    const createScopedBus = eventsMod.createScopedEventBusFactory({})
    const bus = createScopedBus(((name: string) => name) as never)
    await bus.emit('sales.order.created', { id: 'o-1' }, { persistent: true, tenantId: 't-1' })
    await bus.enqueueQueuedRetry!('sales.order.created', { id: 'o-1' }, { tenantId: 't-1' }, ['sub-a'])

    expect(fixture.published).toHaveLength(2)
    expect(JSON.parse(fixture.published[1]!.payload).payload.targetSubscriberIds).toEqual(['sub-a'])
  })
})
