import { createEventBus } from '@open-mercato/events/index'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import type { SubscriberDescriptor } from '@open-mercato/events/types'

/**
 * `dispatchQueued` is the events worker's only way to reach subscribers. The
 * worker used to keep its own registry built from `getCliModules()`, which is
 * populated exclusively by the `mercato` bin - so a worker started any other way
 * dispatched nothing and completed the job silently. Selection now lives here, on
 * the bus that already holds every registered subscriber, which also guarantees
 * the inline-skip and the worker dispatch read one single-delivery decision.
 */
describe('EventBus.dispatchQueued', () => {
  const origFlag = process.env.OM_EVENTS_SINGLE_DELIVERY

  afterEach(() => {
    if (origFlag === undefined) {
      delete process.env.OM_EVENTS_SINGLE_DELIVERY
    }
    else {
      process.env.OM_EVENTS_SINGLE_DELIVERY = origFlag
    }
  })

  function makeBus(subs: SubscriberDescriptor[]) {
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers(subs)
    return bus
  }

  function makeSub(
    id: string,
    event: string,
    persistent: boolean,
    sink: string[],
  ): SubscriberDescriptor {
    return { id, event, persistent, handler: () => { sink.push(id) } }
  }

  test('single-delivery on: pattern-matches and keeps persistent subscribers only', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const calls: string[] = []
    const bus = makeBus([
      makeSub('exact-persistent', 'user.created', true, calls),
      makeSub('exact-ephemeral', 'user.created', false, calls),
      makeSub('wildcard-persistent', '*', true, calls),
      makeSub('wildcard-ephemeral', '*', false, calls),
      makeSub('other-event', 'user.deleted', true, calls),
    ])

    const results = await bus.dispatchQueued('user.created', { id: '1' })

    expect(calls.sort()).toEqual(['exact-persistent', 'wildcard-persistent'])
    expect(results.map((r) => r.subscriberId).sort()).toEqual(['exact-persistent', 'wildcard-persistent'])
    expect(results.every((r) => r.error === undefined)).toBe(true)
  })

  test('selection ignores OM_EVENTS_SINGLE_DELIVERY (producer/worker env skew)', async () => {
    // A worker whose env has the flag OFF must still select persistent
    // subscribers by pattern. Reading the flag here used to fall back to
    // exact-match, which re-ran ephemeral subscribers the producer had already
    // run inline and never reached wildcard persistent subscribers - the failure
    // this change exists to remove, reintroduced under env skew.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const calls: string[] = []
    const bus = makeBus([
      makeSub('exact-persistent', 'user.created', true, calls),
      makeSub('exact-ephemeral', 'user.created', false, calls),
      makeSub('wildcard-persistent', '*', true, calls),
    ])

    await bus.dispatchQueued('user.created', {})

    expect(calls.sort()).toEqual(['exact-persistent', 'wildcard-persistent'])
  })

  test('returns handler failures instead of swallowing them', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const bus = makeBus([
      {
        id: 'boom',
        event: 'user.created',
        persistent: true,
        handler: () => { throw new Error('handler exploded') },
      },
      { id: 'ok', event: 'user.created', persistent: true, handler: () => {} },
    ])

    const results = await bus.dispatchQueued('user.created', {})

    const failed = results.find((r) => r.subscriberId === 'boom')
    const succeeded = results.find((r) => r.subscriberId === 'ok')
    expect((failed?.error as Error).message).toBe('handler exploded')
    expect(succeeded?.error).toBeUndefined()
  })

  test('reports a rejection with an undefined reason as a failure', async () => {
    // `Promise.allSettled` sets `reason: undefined` for `throw undefined` and
    // `Promise.reject()`, so an outcome inferred from `error !== undefined` would
    // score this as a success and let the worker complete the job.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const bus = makeBus([
      {
        id: 'throws-undefined',
        event: 'user.created',
        persistent: true,
        handler: () => { throw undefined },
      },
      {
        id: 'rejects-undefined',
        event: 'user.created',
        persistent: true,
        handler: () => Promise.reject(),
      },
    ])

    const results = await bus.dispatchQueued('user.created', {})

    expect(results.map((r) => ({ id: r.subscriberId, ok: r.ok })).sort((a, b) => a.id.localeCompare(b.id)))
      .toEqual([
        { id: 'rejects-undefined', ok: false },
        { id: 'throws-undefined', ok: false },
      ])
    expect(results.every((r) => r.error === undefined)).toBe(true)
  })

  test('forwards trusted scope and the concrete event name to wildcard subscribers', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const seen: Array<Record<string, unknown>> = []
    const bus = makeBus([
      {
        id: 'wildcard',
        event: '*',
        persistent: true,
        handler: (_payload, ctx) => {
          seen.push({
            eventName: ctx.eventName,
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
          })
        },
      },
    ])

    await bus.dispatchQueued('customers.deal.won', {}, { tenantId: 't1', organizationId: 'o1' })

    expect(seen).toEqual([{ eventName: 'customers.deal.won', tenantId: 't1', organizationId: 'o1' }])
  })

  test('falls back to the registered pattern when a subscriber has no id', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.on('user.created', () => {}, { persistent: true })

    const results = await bus.dispatchQueued('user.created', {})

    expect(results).toEqual([{ subscriberId: 'user.created', ok: true }])
  })

  test('prefers the caller-supplied resolver over the bus creation one', async () => {
    // The events worker passes its per-job `ctx.resolve` so subscribers bind to
    // that job's container. Under `OM_BOOTSTRAP_CACHE` the bus may be a cached
    // instance whose captured resolver still points at the container that
    // bootstrapped first, which would share one `em` across concurrent jobs.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    let resolved: unknown = null
    const bus = createEventBus({ resolve: ((name: string) => `bus:${name}`) as never })
    bus.on('user.created', (_payload, ctx) => { resolved = ctx.resolve('em') }, { persistent: true })

    await bus.dispatchQueued('user.created', {}, undefined, ((name: string) => `job:${name}`) as never)

    expect(resolved).toBe('job:em')
  })

  test('falls back to the bus resolver when the caller supplies none', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    let resolved: unknown = null
    const bus = createEventBus({ resolve: ((name: string) => `bus:${name}`) as never })
    bus.on('user.created', (_payload, ctx) => { resolved = ctx.resolve('em') }, { persistent: true })

    await bus.dispatchQueued('user.created', {})

    expect(resolved).toBe('bus:em')
  })

  test('prefers the caller-supplied container over the bus creation one', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const busContainer = { resolve: ((name: string) => `bus:${name}`) as never, register: jest.fn() }
    const jobContainer = { resolve: ((name: string) => `job:${name}`) as never, register: jest.fn() }
    let seen: unknown = null
    const bus = createEventBus({ resolve: busContainer.resolve, container: busContainer })
    bus.on('user.created', (_payload, ctx) => { seen = ctx.container }, { persistent: true })

    await bus.dispatchQueued('user.created', {}, undefined, jobContainer.resolve, jobContainer)

    expect(seen).toBe(jobContainer)
  })

  test('falls back to the bus container when the caller supplies none', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const busContainer = { resolve: ((name: string) => `bus:${name}`) as never, register: jest.fn() }
    let seen: unknown = null
    const bus = createEventBus({ resolve: busContainer.resolve, container: busContainer })
    bus.on('user.created', (_payload, ctx) => { seen = ctx.container }, { persistent: true })

    await bus.dispatchQueued('user.created', {})

    expect(seen).toBe(busContainer)
  })

  test('a caller resolver without a container never pairs with the bus container', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const busContainer = { resolve: ((name: string) => `bus:${name}`) as never, register: jest.fn() }
    const jobResolve = ((name: string) => `job:${name}`) as never
    let seenContainer: unknown = 'unset'
    let resolved: unknown = null
    const bus = createEventBus({ resolve: busContainer.resolve, container: busContainer })
    bus.on('user.created', (_payload, ctx) => {
      seenContainer = ctx.container
      resolved = ctx.resolve('em')
    }, { persistent: true })

    await bus.dispatchQueued('user.created', {}, undefined, jobResolve)

    expect(resolved).toBe('job:em')
    expect(seenContainer).toBeUndefined()
  })

  test('a caller container without a resolver resolves through that container', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const busContainer = { resolve: ((name: string) => `bus:${name}`) as never, register: jest.fn() }
    const jobContainer = { resolve: ((name: string) => `job:${name}`) as never, register: jest.fn() }
    let seenContainer: unknown = null
    let resolved: unknown = null
    const bus = createEventBus({ resolve: busContainer.resolve, container: busContainer })
    bus.on('user.created', (_payload, ctx) => {
      seenContainer = ctx.container
      resolved = ctx.resolve('em')
    }, { persistent: true })

    await bus.dispatchQueued('user.created', {}, undefined, undefined, jobContainer)

    expect(seenContainer).toBe(jobContainer)
    expect(resolved).toBe('job:em')
  })

  test('the bus resolver passed explicitly keeps the bus container', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const busContainer = { resolve: ((name: string) => `bus:${name}`) as never, register: jest.fn() }
    let seenContainer: unknown = null
    const bus = createEventBus({ resolve: busContainer.resolve, container: busContainer })
    bus.on('user.created', (_payload, ctx) => { seenContainer = ctx.container }, { persistent: true })

    await bus.dispatchQueued('user.created', {}, undefined, busContainer.resolve)

    expect(seenContainer).toBe(busContainer)
  })

  test('returns an empty result set when nothing matches', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const bus = makeBus([makeSub('other', 'user.deleted', true, [])])

    expect(await bus.dispatchQueued('user.created', {})).toEqual([])
  })

  test('binds normalized cache tenant inside queued subscribers, clears outer tenant for global events, and isolates concurrent calls', async () => {
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    let releaseFirst: (() => void) | null = null
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const seen: Record<string, Array<string | null>> = {}

    const bus = makeBus([
      {
        id: 'cache-tenant-observer',
        event: 'cache.test',
        persistent: true,
        handler: async (payload) => {
          const key = (payload as { key: string }).key
          seen[key] = [getCurrentCacheTenant()]
          if (key === 'first') await gate
          else await Promise.resolve()
          seen[key].push(getCurrentCacheTenant())
        },
      },
    ])

    const first = bus.dispatchQueued('cache.test', { key: 'first' }, { tenantId: tenantA.toUpperCase() })
    const second = bus.dispatchQueued('cache.test', { key: 'second' }, { tenantId: tenantB })
    await second
    releaseFirst?.()
    await first

    await runWithCacheTenant(tenantA, async () => {
      await bus.dispatchQueued('cache.test', { key: 'global' }, { tenantId: null, allowAllTenants: true })
      await bus.dispatchQueued('cache.test', { key: 'non-uuid' }, { tenantId: 'not-a-uuid' })
      expect(getCurrentCacheTenant()).toBe(tenantA)
    })

    expect(seen.first).toEqual([tenantA, tenantA])
    expect(seen.second).toEqual([tenantB, tenantB])
    expect(seen.global).toEqual([null, null])
    expect(seen['non-uuid']).toEqual([null, null])
    expect(getCurrentCacheTenant()).toBeNull()
  })
})
