import { randomUUID } from 'node:crypto'
import type { JobContext } from '@open-mercato/queue'
import { createQueue } from '@open-mercato/queue/factory'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createEventBus } from '../../../../bus'
import type { EventBus, SubscriberDescriptor } from '../../../../types'
import handle, { metadata, EVENTS_QUEUE_NAME, resolveEventsWorkerConcurrency } from '../events.worker'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const workerLoggerError = createLogger('events').error as jest.Mock
const workerLoggerWarn = createLogger('events').warn as jest.Mock
const workerLoggerDebug = createLogger('events').debug as jest.Mock

type WorkerJob = Parameters<typeof handle>[0]

type WorkerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

const createMockJob = (
  event: string,
  payload: unknown,
  options?: WorkerJob['payload']['options'],
  extra?: Pick<WorkerJob['payload'], 'persistentDeliveredInline' | 'scopeProvenance' | 'targetSubscriberIds'>,
): WorkerJob => ({
  id: 'test-job-id',
  payload: { event, payload, options, ...extra },
  createdAt: new Date().toISOString(),
})

/**
 * The worker resolves its subscribers from the DI event bus, so the fixture is a
 * real bus with subscribers registered on it - exactly what
 * `createRequestContainer` hands a worker job. The CLI module registry is never
 * touched here; that it is not needed IS the regression this suite pins.
 */
function createBusWith(subs: SubscriberDescriptor[]): EventBus {
  const bus = createEventBus({ resolve: <T = unknown>(name: string): T => {
    throw new Error(`No mock for ${name}`)
  } })
  bus.registerModuleSubscribers(subs)
  return bus
}

function createMockContext(bus?: EventBus): WorkerContext {
  return {
    jobId: 'test-job-id',
    attemptNumber: 1,
    queueName: 'events',
    resolve: <T = unknown>(name: string): T => {
      if (name === 'eventBus' && bus) {
        return bus as unknown as T
      }
      throw new Error(`No mock for ${name}`)
    },
  }
}

describe('Events Worker', () => {
  const ORIG_SINGLE_DELIVERY = process.env.OM_EVENTS_SINGLE_DELIVERY

  beforeEach(() => {
    jest.mocked(reportTelemetryError).mockClear()
    workerLoggerError.mockClear()
    workerLoggerWarn.mockClear()
    workerLoggerDebug.mockClear()
  })

  function restoreEnv(name: string, original: string | undefined): void {
    if (original === undefined) {
      delete process.env[name]
      return
    }
    process.env[name] = original
  }

  afterEach(() => {
    restoreEnv('OM_EVENTS_SINGLE_DELIVERY', ORIG_SINGLE_DELIVERY)
  })

  describe('metadata', () => {
    it('should export correct queue name', () => {
      expect(metadata.queue).toBe('events')
      expect(EVENTS_QUEUE_NAME).toBe('events')
    })

    it('should have default concurrency of 1', () => {
      expect(metadata.concurrency).toBe(1)
    })

    it('EVT-16: clamps WORKERS_EVENTS_CONCURRENCY to [1, 20] and falls back to 1 on invalid input', () => {
      expect(resolveEventsWorkerConcurrency(undefined)).toBe(1)
      expect(resolveEventsWorkerConcurrency('')).toBe(1)
      expect(resolveEventsWorkerConcurrency('abc')).toBe(1)
      expect(resolveEventsWorkerConcurrency('0')).toBe(1)
      expect(resolveEventsWorkerConcurrency('-5')).toBe(1)
      expect(resolveEventsWorkerConcurrency('7')).toBe(7)
      expect(resolveEventsWorkerConcurrency('20')).toBe(20)
      expect(resolveEventsWorkerConcurrency('1000')).toBe(20)
    })
  })

  describe('subscriber registry resolution', () => {
    it('dispatches subscribers registered only on the bus, with no CLI module registry', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const calls: unknown[] = []
      const bus = createBusWith([
        {
          id: 'webhooks:outbound-dispatch',
          event: '*',
          persistent: true,
          handler: (payload) => { calls.push(payload) },
        },
      ])

      await handle(createMockJob('customers.deal.won', { id: 'deal-1' }), createMockContext(bus))

      expect(calls).toEqual([{ id: 'deal-1' }])
    })

    it('hands subscribers the per-job container from ctx.container', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const seen: unknown[] = []
      const bus = createBusWith([
        {
          id: 'demo:container-probe',
          event: 'user.created',
          persistent: true,
          handler: (_payload, ctx) => { seen.push(ctx.container) },
        },
      ])
      const baseContext = createMockContext(bus)
      const jobContainer = { resolve: baseContext.resolve, register: jest.fn() }

      await handle(createMockJob('user.created', {}), { ...baseContext, container: jobContainer })

      expect(seen).toEqual([jobContainer])
    })

    it.each([undefined, eventScopeProvenanceVersion])('preserves an existing inferred tenant marker (version %s)', async (scopeProvenance) => {
      const subscriber = jest.fn()
      const bus = createBusWith([{ id: 'probe', event: 'test.event', persistent: true, handler: subscriber }])
      const options = { tenantId: 'tenant-1', databaseTenantInferred: true }
      await handle(createMockJob('test.event', {}, options, { scopeProvenance }), createMockContext(bus))
      expect(subscriber).toHaveBeenCalledWith({}, expect.objectContaining(options))
      expect(workerLoggerWarn).not.toHaveBeenCalled()
    })

    it.each([
      ['legacy tenant-only job', undefined, undefined],
      ['legacy job with a blank organization', undefined, ' '],
      ['job with an unknown scope version', 2, null],
    ] as const)('marks the tenant and logs the event and job IDs for a %s', async (_name, scopeProvenance, organizationId) => {
      const subscriber = jest.fn()
      const bus = createBusWith([{ id: 'probe', event: 'test.event', persistent: true, handler: subscriber }])
      const options = { tenantId: 'tenant-1', organizationId }
      const job = createMockJob('test.event', {}, options, { scopeProvenance })

      await handle(job, createMockContext(bus))

      expect(subscriber).toHaveBeenCalledWith({}, expect.objectContaining({
        tenantId: options.tenantId, organizationId: organizationId ?? null, databaseTenantInferred: true,
      }))
      expect(workerLoggerWarn).toHaveBeenCalledWith(
        'Outbound webhook dispatch withheld for legacy queued event without producer scope provenance',
        { event: 'test.event', jobId: job.id },
      )
    })

    it.each([
      ['legacy organization-scoped job', undefined, 'tenant-1', 'org-1'],
      ['legacy job without a tenant', undefined, null, null],
      ['stamped tenant-wide job', eventScopeProvenanceVersion, 'tenant-1', null],
    ] as const)('preserves the scope of a %s', async (_name, scopeProvenance, tenantId, organizationId) => {
      const subscriber = jest.fn()
      const bus = createBusWith([{ id: 'probe', event: 'test.event', persistent: true, handler: subscriber }])
      const options = { tenantId, organizationId }

      await handle(createMockJob('test.event', {}, options, { scopeProvenance }), createMockContext(bus))

      expect(subscriber).toHaveBeenCalledWith({}, expect.objectContaining(options))
      expect(subscriber.mock.calls[0][1]).not.toHaveProperty('databaseTenantInferred')
      expect(workerLoggerWarn).not.toHaveBeenCalled()
    })

    it('throws an actionable error when the job container has no event bus', async () => {
      const job = createMockJob('user.created', {})

      await expect(handle(job, createMockContext())).rejects.toThrow(
        /no "eventBus" in the job container/,
      )
      await expect(handle(job, createMockContext())).rejects.toThrow(
        /mercato queue worker events/,
      )
    })

    it('throws when the resolved bus predates dispatchQueued', async () => {
      const staleBus = { emit: jest.fn(), on: jest.fn() } as unknown as EventBus

      await expect(handle(createMockJob('user.created', {}), createMockContext(staleBus))).rejects.toThrow(
        /has no dispatchQueued/,
      )
    })

    it('picks up subscribers registered after an earlier job was dispatched', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const calls: string[] = []
      const bus = createBusWith([])

      await handle(createMockJob('user.created', {}), createMockContext(bus))
      expect(calls).toEqual([])

      bus.registerModuleSubscribers([
        { id: 'late', event: 'user.created', persistent: true, handler: () => { calls.push('late') } },
      ])

      await handle(createMockJob('user.created', {}), createMockContext(bus))
      expect(calls).toEqual(['late'])
    })
  })

  describe('producer stamp (persistentDeliveredInline)', () => {
    it.each(['true', 'false'])(
      'dispatches nothing when the producer already delivered inline (flag=%s)',
      async (flag) => {
        process.env.OM_EVENTS_SINGLE_DELIVERY = flag
        const calls: string[] = []
        const bus = createBusWith([
          { id: 'p', event: 'user.created', persistent: true, handler: () => { calls.push('p') } },
          { id: 'e', event: 'user.created', persistent: false, handler: () => { calls.push('e') } },
        ])

        await handle(
          createMockJob('user.created', {}, undefined, { persistentDeliveredInline: true }),
          createMockContext(bus),
        )

        expect(calls).toEqual([])
      },
    )

    it('dispatches normally when the stamp is absent', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const calls: string[] = []
      const bus = createBusWith([
        { id: 'p', event: 'user.created', persistent: true, handler: () => { calls.push('p') } },
      ])

      await handle(createMockJob('user.created', {}), createMockContext(bus))

      expect(calls).toEqual(['p'])
    })
  })

  describe('handle', () => {
    // The worker only ever dispatches `persistent` subscribers, by pattern, and
    // that selection does not depend on OM_EVENTS_SINGLE_DELIVERY - the job's
    // stamp carries the producer's decision instead. These fixtures are therefore
    // all persistent.

    it('should do nothing when no subscribers are registered', async () => {
      const job = createMockJob('test.event', { data: 'test' })

      await expect(handle(job, createMockContext(createBusWith([])))).resolves.toBeUndefined()
    })

    it('should dispatch event to matching subscribers', async () => {
      const receivedPayloads: unknown[] = []
      const bus = createBusWith([
        {
          id: 'test:subscriber1',
          event: 'user.created',
          persistent: true,
          handler: (payload) => { receivedPayloads.push(payload) },
        },
      ])

      await handle(
        createMockJob('user.created', { userId: '123', name: 'Test User' }),
        createMockContext(bus),
      )

      expect(receivedPayloads).toEqual([{ userId: '123', name: 'Test User' }])
    })

    it('should dispatch to multiple subscribers for same event', async () => {
      const subscriber1Calls: unknown[] = []
      const subscriber2Calls: unknown[] = []
      const bus = createBusWith([
        { id: 'a:subscriber', event: 'order.placed', persistent: true, handler: (p) => { subscriber1Calls.push(p) } },
        { id: 'b:subscriber', event: 'order.placed', persistent: true, handler: (p) => { subscriber2Calls.push(p) } },
      ])

      await handle(createMockJob('order.placed', { orderId: '456' }), createMockContext(bus))

      expect(subscriber1Calls).toEqual([{ orderId: '456' }])
      expect(subscriber2Calls).toEqual([{ orderId: '456' }])
    })

    it('should not dispatch to non-matching event subscribers', async () => {
      const receivedPayloads: unknown[] = []
      const bus = createBusWith([
        { id: 'test:subscriber', event: 'user.created', persistent: true, handler: (p) => { receivedPayloads.push(p) } },
      ])

      await handle(createMockJob('user.deleted', { userId: '123' }), createMockContext(bus))

      expect(receivedPayloads).toEqual([])
    })

    it('should pass resolve function to subscriber context', async () => {
      let capturedContext: unknown = null
      const bus = createBusWith([
        { id: 'test:subscriber', event: 'test.event', persistent: true, handler: (_p, ctx) => { capturedContext = ctx } },
      ])

      await handle(createMockJob('test.event', {}), createMockContext(bus))

      expect(capturedContext).toBeDefined()
      expect((capturedContext as { resolve: unknown }).resolve).toBeDefined()
    })

    it('should hand subscribers the JOB container resolver, not the bus creation one', async () => {
      // `toBeDefined()` above passes whichever resolver is threaded, so it cannot
      // catch the two being swapped. Pin the identity with sentinels that differ:
      // the worker must pass its own ctx.resolve, which is the container
      // createPerJobWorkerHandler built for this job. Under OM_BOOTSTRAP_CACHE the
      // bus is replayed across jobs while its captured resolver stays bound to the
      // first container, so resolving `em` from it would share one EntityManager
      // across concurrent jobs - the interleaving of issue #2970.
      const busEm = { id: 'em-from-the-container-that-built-the-bus' }
      const perJobEm = { id: 'em-for-this-job' }
      let resolvedEm: unknown = null

      const bus = createEventBus({
        resolve: (<T = unknown>(name: string): T => {
          if (name === 'em') {
            return busEm as unknown as T
          }
          throw new Error(`No mock for ${name}`)
        }),
      })
      bus.registerModuleSubscribers([
        { id: 'test:subscriber', event: 'test.event', persistent: true, handler: (_p, ctx) => { resolvedEm = ctx.resolve('em') } },
      ])

      const ctx: WorkerContext = {
        jobId: 'test-job-id',
        attemptNumber: 1,
        queueName: 'events',
        resolve: <T = unknown>(name: string): T => {
          if (name === 'eventBus') {
            return bus as unknown as T
          }
          if (name === 'em') {
            return perJobEm as unknown as T
          }
          throw new Error(`No mock for ${name}`)
        },
      }

      await handle(createMockJob('test.event', {}), ctx)

      expect(resolvedEm).toBe(perJobEm)
    })

    it('should pass trusted tenant and organization scope to subscriber context', async () => {
      let capturedContext: { tenantId?: string | null; organizationId?: string | null } | null = null
      const bus = createBusWith([
        {
          id: 'test:subscriber',
          event: 'test.event',
          persistent: true,
          handler: (_p, ctx) => {
            capturedContext = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
          },
        },
      ])

      await handle(
        createMockJob('test.event', {}, { tenantId: 'tenant-1', organizationId: 'org-1' }),
        createMockContext(bus),
      )

      expect(capturedContext).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
    })

    it('should not trust payload scope when trusted scope is omitted', async () => {
      let eventScope: unknown = null
      let capturedContext: { tenantId?: string | null; organizationId?: string | null } | null = null
      const bus = createBusWith([
        {
          id: 'test:subscriber',
          event: 'test.event',
          persistent: true,
          handler: (_p, ctx) => {
            eventScope = ctx.eventScope
            capturedContext = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
          },
        },
      ])

      await handle(
        createMockJob('test.event', { tenantId: 'payload-tenant', organizationId: 'payload-org' }),
        createMockContext(bus),
      )

      expect(capturedContext).toEqual({ tenantId: null, organizationId: null })
      expect(eventScope).toBeUndefined()

      await handle(createMockJob('test.event', {}, { tenantId: null }), createMockContext(bus))
      expect(eventScope).toStrictEqual({ tenantId: null, organizationId: undefined })

      await handle(createMockJob('test.event', {}, { tenantId: null, allowAllTenants: true }), createMockContext(bus))
      expect(eventScope).toStrictEqual({ tenantId: null, organizationId: undefined, allowAllTenants: true })
    })

    it('should handle synchronous handlers', async () => {
      let called = false
      const bus = createBusWith([
        { id: 'test:sync-subscriber', event: 'sync.event', persistent: true, handler: () => { called = true } },
      ])

      await handle(createMockJob('sync.event', {}), createMockContext(bus))

      expect(called).toBe(true)
    })

    it('isolates partial fan-out failures by enqueuing targeted retries only for failed subscribers', async () => {
      const subscriber1Calls: unknown[] = []
      const subscriber2Calls: unknown[] = []
      const bus = createBusWith([
        {
          id: 'a:failing-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async () => {
            subscriber1Calls.push('called')
            throw new Error('Subscriber A failed')
          },
        },
        {
          id: 'b:working-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async (payload) => { subscriber2Calls.push(payload) },
        },
      ])
      const enqueueQueuedRetry = jest.fn(async () => undefined)
      const busWithRetrySpy: EventBus = { ...bus, enqueueQueuedRetry }

      await expect(
        handle(createMockJob('test.event', { data: 'test' }, { tenantId: 't1', organizationId: 'o1' }), createMockContext(busWithRetrySpy)),
      ).resolves.toBeUndefined()

      expect(subscriber1Calls.length).toBe(1)
      expect(subscriber2Calls).toEqual([{ data: 'test' }])
      expect(enqueueQueuedRetry).toHaveBeenCalledTimes(1)
      expect(enqueueQueuedRetry).toHaveBeenCalledWith(
        'test.event',
        { data: 'test' },
        { tenantId: 't1', organizationId: 'o1', allowAllTenants: undefined },
        ['a:failing-subscriber'],
      )
      expect(workerLoggerError).toHaveBeenCalledTimes(1)
      expect(workerLoggerError).toHaveBeenCalledWith('Subscriber failed for event', {
        event: 'test.event',
        subscriberId: 'a:failing-subscriber',
        err: expect.objectContaining({ message: 'Subscriber A failed' }),
      })

      // Replaying the targeted retry job invokes ONLY the failed subscriber, never the succeeded sibling.
      await expect(
        handle(
          createMockJob('test.event', { data: 'test' }, { tenantId: 't1', organizationId: 'o1' }, { targetSubscriberIds: ['a:failing-subscriber'] }),
          createMockContext(busWithRetrySpy),
        ),
      ).rejects.toThrow('[internal] 1/1 subscriber(s) failed for event "test.event": a:failing-subscriber')
      expect(subscriber1Calls.length).toBe(2)
      expect(subscriber2Calls).toEqual([{ data: 'test' }])
    })

    it('retains the failed targets on the original job if the isolated retry cannot be queued', async () => {
      const completed = jest.fn()
      const transient = jest.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValue(undefined)
      const bus = createBusWith([
        { id: 'events:a', event: 'test.event', persistent: true, handler: completed },
        { id: 'events:b', event: 'test.event', persistent: true, handler: transient },
      ])
      const job = createMockJob('test.event', { data: 'test' })
      const ctx = {
        ...createMockContext({ ...bus, enqueueQueuedRetry: async () => { throw new Error('unavailable') } }),
        saveRetryState: jest.fn(async (retryState) => { job.metadata = { retryState } }),
      }
      await expect(handle(job, ctx)).rejects.toThrow('events:b')
      expect(ctx.saveRetryState).toHaveBeenCalledWith({ targetSubscriberIds: ['events:b'] })
      await handle(job, { ...ctx, attemptNumber: 2 })
      expect(completed).toHaveBeenCalledTimes(1)
      expect(transient).toHaveBeenCalledTimes(2)
    })

    const redisUrl = process.env.QUEUE_TEST_REDIS_URL
    const itWithRedis = redisUrl ? it : it.skip
    itWithRedis('retries only unfinished subscribers on the original BullMQ job after an isolated enqueue failure', async () => {
      const completed = jest.fn()
      const transient = jest.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValue(undefined)
      const enqueueQueuedRetry = jest.fn().mockRejectedValue(new Error('unavailable'))
      const bus = createBusWith([
        { id: 'events:a', event: 'test.event', persistent: true, handler: completed },
        { id: 'events:b', event: 'test.event', persistent: true, handler: transient },
      ])
      const { resolve } = createMockContext({ ...bus, enqueueQueuedRetry })
      const queue = createQueue<WorkerJob['payload']>(`events-checkpoint-${randomUUID()}`, 'async', {
        connection: { url: redisUrl }, attempts: 2, concurrency: 1,
      })
      const attempts: Array<{ id: string; attempt: number; retryState: unknown }> = []
      try {
        await queue.process(async (job, ctx) => {
          attempts.push({ id: ctx.jobId, attempt: ctx.attemptNumber, retryState: job.metadata?.retryState })
          await handle(job, { ...ctx, resolve })
        })
        const id = await queue.enqueue({ event: 'test.event', payload: { data: 'test' } })
        const deadline = Date.now() + 15_000
        let counts = await queue.getJobCounts()
        while (!counts.completed && !counts.failed && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          counts = await queue.getJobCounts()
        }
        expect(counts).toMatchObject({ completed: 1, failed: 0, waiting: 0, active: 0 })
        expect(attempts).toEqual([
          { id, attempt: 1, retryState: undefined },
          { id, attempt: 2, retryState: { targetSubscriberIds: ['events:b'] } },
        ])
        expect(enqueueQueuedRetry).toHaveBeenCalledTimes(1)
        expect(completed).toHaveBeenCalledTimes(1)
        expect(transient).toHaveBeenCalledTimes(2)
      } finally {
        await queue.clear().catch(() => undefined)
        await queue.close()
      }
    }, 30_000)

    it('falls back to throwing when isolated retry enqueue fails', async () => {
      const bus = createBusWith([
        {
          id: 'a:failing-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async () => { throw new Error('Subscriber A failed') },
        },
        {
          id: 'b:working-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async () => undefined,
        },
      ])
      const busWithFailingEnqueue: EventBus = {
        ...bus,
        enqueueQueuedRetry: jest.fn(async () => { throw new Error('queue down with private connection details') }),
      }

      await expect(
        handle(createMockJob('test.event', { data: 'test' }), createMockContext(busWithFailingEnqueue)),
      ).rejects.toThrow('[internal] 1/2 subscriber(s) failed for event "test.event": a:failing-subscriber')
      const retryError = expect.objectContaining({ message: '[internal] Failed to enqueue isolated event retry' })
      expect(reportTelemetryError).toHaveBeenCalledWith(retryError, {
        module: 'events',
        code: 'events.retry_enqueue_failed',
      })
      expect(workerLoggerError).toHaveBeenCalledWith('Failed to enqueue isolated retry for subscriber', {
        event: 'test.event',
        subscriberId: 'a:failing-subscriber',
        err: retryError,
      })
    })

    it('should dispatch subscribers in parallel, not sequentially', async () => {
      const executionLog: Array<{ id: string; phase: 'start' | 'end'; time: number }> = []

      const createDelayedHandler = (id: string, delayMs: number) => async () => {
        executionLog.push({ id, phase: 'start', time: Date.now() })
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        executionLog.push({ id, phase: 'end', time: Date.now() })
      }

      const bus = createBusWith([
        { id: 'a:slow', event: 'test.parallel', persistent: true, handler: createDelayedHandler('a:slow', 100) },
        { id: 'b:slow', event: 'test.parallel', persistent: true, handler: createDelayedHandler('b:slow', 100) },
        { id: 'c:slow', event: 'test.parallel', persistent: true, handler: createDelayedHandler('c:slow', 100) },
      ])

      await handle(createMockJob('test.parallel', {}), createMockContext(bus))

      const starts = executionLog.filter((e) => e.phase === 'start')
      const ends = executionLog.filter((e) => e.phase === 'end')
      expect(starts).toHaveLength(3)
      expect(ends).toHaveLength(3)

      const lastStart = Math.max(...starts.map((e) => e.time))
      const firstEnd = Math.min(...ends.map((e) => e.time))
      // Parallel dispatch: every subscriber must have started before any finished.
      // Sequential would produce firstEnd < lastStart. This structural check is
      // robust to CI timing jitter, unlike a wall-clock total-duration assertion.
      expect(lastStart).toBeLessThanOrEqual(firstEnd)
    })

    it('should throw when all subscribers fail', async () => {
      const bus = createBusWith([
        {
          id: 'a:failing-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async () => { throw new Error('Subscriber A failed') },
        },
        {
          id: 'b:failing-subscriber',
          event: 'test.event',
          persistent: true,
          handler: async () => { throw new Error('Subscriber B failed') },
        },
      ])

      await expect(handle(createMockJob('test.event', { data: 'test' }), createMockContext(bus))).rejects.toThrow(
        '[internal] 2/2 subscriber(s) failed for event "test.event": a:failing-subscriber, b:failing-subscriber'
      )

      expect(workerLoggerError).toHaveBeenCalledTimes(2)
    })
  })

  describe('single-delivery dispatch (OM_EVENTS_SINGLE_DELIVERY) — issue #2960', () => {
    it('flag ON: dispatches wildcard persistent subscribers that exact-match never reached', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const calls: string[] = []
      const bus = createBusWith([
        { id: 'wildcard:persistent', event: '*', persistent: true, handler: () => { calls.push('wild') } },
      ])

      await handle(createMockJob('any.event', {}), createMockContext(bus))

      expect(calls).toEqual(['wild'])
    })

    it('flag ON: excludes non-persistent subscribers from worker dispatch', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
      const calls: string[] = []
      const bus = createBusWith([
        { id: 'p', event: 'user.created', persistent: true, handler: () => { calls.push('p') } },
        { id: 'e', event: 'user.created', persistent: false, handler: () => { calls.push('e') } },
      ])

      await handle(createMockJob('user.created', {}), createMockContext(bus))

      expect(calls).toEqual(['p'])
    })

    it('worker selection ignores the flag: wildcard persistent subscribers are always reached', async () => {
      delete process.env.OM_EVENTS_SINGLE_DELIVERY
      const calls: string[] = []
      const bus = createBusWith([
        { id: 'p', event: 'user.created', persistent: true, handler: () => { calls.push('p') } },
        { id: 'w', event: '*', persistent: true, handler: () => { calls.push('w') } },
      ])

      await handle(createMockJob('user.created', {}), createMockContext(bus))

      // Default-on: pattern dispatch reaches both the exact-match and the wildcard
      // persistent subscriber.
      expect(calls.sort()).toEqual(['p', 'w'])
    })

    it('forwards eventName and trusted scope to persistent wildcard subscribers', async () => {
      delete process.env.OM_EVENTS_SINGLE_DELIVERY
      const contexts: Array<{
        eventName?: string
        tenantId?: string | null
        organizationId?: string | null
      }> = []
      const bus = createBusWith([
        {
          id: 'workflow:event-trigger',
          event: '*',
          persistent: true,
          handler: (_payload, ctx) => {
            contexts.push({
              eventName: ctx.eventName,
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId,
            })
          },
        },
      ])

      await handle(
        createMockJob(
          'customers.deal.created',
          { id: 'deal-1', tenantId: 'payload-tenant', organizationId: 'payload-org' },
          { tenantId: 'trusted-tenant', organizationId: 'trusted-org' },
        ),
        createMockContext(bus),
      )

      expect(contexts).toEqual([{
        eventName: 'customers.deal.created',
        tenantId: 'trusted-tenant',
        organizationId: 'trusted-org',
      }])
    })

    // Producer/worker env skew: the worker's own flag must not change selection.
    // A stamp-less job reaching a worker with the flag OFF used to fall back to
    // exact-match, re-running ephemerals and missing wildcards.
    it('flag explicitly OFF on the worker still selects persistent subscribers by pattern', async () => {
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
      const calls: string[] = []
      const bus = createBusWith([
        { id: 'p', event: 'user.created', persistent: true, handler: () => { calls.push('p') } },
        { id: 'w', event: '*', persistent: true, handler: () => { calls.push('w') } },
      ])

      await handle(createMockJob('user.created', {}), createMockContext(bus))

      expect(calls.sort()).toEqual(['p', 'w'])
    })
  })

  describe('zero-subscriber reporting', () => {
    it('warns once per event name, then drops to debug', async () => {
      // This line is the last remaining visibility into the silent-loss path the
      // whole change exists to close, so it has to stay findable - but an install
      // carrying none of the wildcard persistent subscribers would otherwise get
      // one `warn` per queued event forever, and a warning that fires in steady
      // state is one operators learn to skip past.
      //
      // The event name is unique to this test on purpose: the suppression set is
      // module state shared across the whole file, so a name another test already
      // dispatched would have consumed the first-call `warn`.
      const bus = createBusWith([
        { id: 'unrelated', event: 'other.event', persistent: true, handler: () => {} },
      ])

      await handle(createMockJob('nobody.listens.here', {}), createMockContext(bus))

      expect(workerLoggerWarn).toHaveBeenCalledTimes(1)
      expect(workerLoggerWarn).toHaveBeenCalledWith('Queued event dispatched to zero subscribers', {
        event: 'nobody.listens.here',
        jobId: 'test-job-id',
      })
      expect(workerLoggerDebug).not.toHaveBeenCalled()

      await handle(createMockJob('nobody.listens.here', {}), createMockContext(bus))

      expect(workerLoggerWarn).toHaveBeenCalledTimes(1)
      expect(workerLoggerDebug).toHaveBeenCalledTimes(1)
      expect(workerLoggerDebug).toHaveBeenCalledWith('Queued event dispatched to zero subscribers', {
        event: 'nobody.listens.here',
        jobId: 'test-job-id',
      })
    })

    it('EVT-10: enqueues a single atomic retry job for multiple failed subscribers and logs real errors', async () => {
      const bus = createBusWith([
        { id: 'a:fail', event: 'order.created', persistent: true, handler: async () => { throw new Error('real err A') } },
        { id: 'b:fail', event: 'order.created', persistent: true, handler: async () => { throw new Error('real err B') } },
        { id: 'c:ok', event: 'order.created', persistent: true, handler: async () => undefined },
      ])
      const enqueueQueuedRetry = jest.fn(async () => undefined)
      const busWithSpy: EventBus = { ...bus, enqueueQueuedRetry }

      await expect(
        handle(
          createMockJob('order.created', { id: 'o-1' }, { tenantId: 't1', organizationId: 'o1' }),
          createMockContext(busWithSpy),
        ),
      ).resolves.toBeUndefined()

      expect(enqueueQueuedRetry).toHaveBeenCalledTimes(1)
      expect(enqueueQueuedRetry).toHaveBeenCalledWith(
        'order.created',
        { id: 'o-1' },
        { tenantId: 't1', organizationId: 'o1', organizationIds: undefined, allowAllTenants: undefined },
        ['a:fail', 'b:fail'],
      )
      expect(workerLoggerError).toHaveBeenCalledWith('Subscriber failed for event', {
        event: 'order.created',
        subscriberId: 'a:fail',
        err: expect.objectContaining({ message: 'real err A' }),
      })
      expect(workerLoggerError).toHaveBeenCalledWith('Subscriber failed for event', {
        event: 'order.created',
        subscriberId: 'b:fail',
        err: expect.objectContaining({ message: 'real err B' }),
      })
    })

    it('EVT-10: warns and reports telemetry when a targeted retry matches zero subscribers', async () => {
      const bus = createBusWith([
        { id: 'renamed:subscriber', event: 'order.created', persistent: true, handler: async () => undefined },
      ])

      await handle(
        createMockJob('order.created', { id: 'o-1' }, undefined, { targetSubscriberIds: ['removed:subscriber'] }),
        createMockContext(bus),
      )

      expect(workerLoggerWarn).toHaveBeenCalledWith('Targeted retry event matched zero subscribers', {
        event: 'order.created',
        jobId: 'test-job-id',
        targetSubscriberIds: ['removed:subscriber'],
      })
      expect(reportTelemetryError).toHaveBeenCalledWith(
        expect.objectContaining({ message: '[internal] Targeted retry event matched zero subscribers' }),
        {
          module: 'events',
          code: 'events.targeted_retry_missing_subscribers',
          attributes: { event: 'order.created' },
        },
      )
    })
  })

  describe('cache tenant binding', () => {
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    it('binds normalized lowercase cache tenant, clears outer tenant on global events, ignores metadata._tenant, and fails closed on conflicts', async () => {
      const observed: Array<string | null> = []
      const bus = createBusWith([
        {
          id: 'cache:observer',
          event: 'cache.worker.test',
          persistent: true,
          handler: () => {
            observed.push(getCurrentCacheTenant())
          },
        },
      ])

      await runWithCacheTenant(tenantA, async () => {
        // Valid uppercase tenant UUID in event options
        await handle(
          createMockJob('cache.worker.test', {}, { tenantId: ` ${tenantB.toUpperCase()} ` }),
          createMockContext(bus),
        )
        // Global event explicitly clears outer tenant
        await handle(
          createMockJob('cache.worker.test', {}, { tenantId: null, allowAllTenants: true }),
          createMockContext(bus),
        )
        // Observability-only metadata._tenant must be ignored
        await handle(
          { ...createMockJob('cache.worker.test', {}), metadata: { _tenant: tenantB } },
          createMockContext(bus),
        )
        // Conflicting metadata.tenantId vs options.tenantId must fail closed to null all the way into subscribers
        await handle(
          {
            ...createMockJob('cache.worker.test', {}, { tenantId: tenantB }),
            metadata: { tenantId: tenantA },
          },
          createMockContext(bus),
        )
        expect(getCurrentCacheTenant()).toBe(tenantA)
      })

      expect(observed).toEqual([tenantB, null, null, null])
      expect(getCurrentCacheTenant()).toBeNull()
    })
  })
})
