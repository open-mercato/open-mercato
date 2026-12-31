import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createModuleEvents } from '@open-mercato/shared/modules/events'
import { createEventBus } from '@open-mercato/events/index'
import type { SubscriberDescriptor } from '@open-mercato/events/types'

/**
 * Regression coverage for issue #2960: persistent subscribers must run on
 * exactly one path under the OM_EVENTS_SINGLE_DELIVERY flag, and the default-off
 * behavior must be preserved byte-for-byte.
 */
describe('Event bus single-delivery (OM_EVENTS_SINGLE_DELIVERY)', () => {
  const origCwd = process.cwd()
  const origFlag = process.env.OM_EVENTS_SINGLE_DELIVERY
  const origAutoSpawn = process.env.AUTO_SPAWN_WORKERS
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'events-single-delivery-'))
    process.chdir(tmp)
    delete process.env.QUEUE_STRATEGY
    delete process.env.EVENTS_STRATEGY
    delete process.env.AUTO_SPAWN_WORKERS
  })

  function restoreEnv(name: string, original: string | undefined): void {
    if (original === undefined) {
      delete process.env[name]
      return
    }
    process.env[name] = original
  }

  afterEach(() => {
    process.chdir(origCwd)
    restoreEnv('OM_EVENTS_SINGLE_DELIVERY', origFlag)
    restoreEnv('AUTO_SPAWN_WORKERS', origAutoSpawn)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  function makeSub(
    id: string,
    event: string,
    persistent: boolean,
    sink: string[],
  ): SubscriberDescriptor {
    return { id, event, persistent, handler: () => { sink.push(id) } }
  }

  function readQueuedJobs(): Array<Record<string, unknown>> {
    const queuePath = path.join(path.resolve('.mercato/queue', 'events'), 'queue.json')
    return JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
  }

  test('resolves a scoped reference only for server subscribers, including retry delivery', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const event = 'sample.reference.created'
    createModuleEvents({
      moduleId: 'sample',
      events: [{ id: event, label: 'Reference', subscriberPayloadService: 'readSample' }] as const,
    })
    const scope = { tenantId: 'tenant', organizationId: 'org' }
    const reference = Object.freeze({ ...scope, id: 'ref' })
    const hydrated = { ...reference, payload: { contents: 'only-for-subscribers' } }
    const load = jest.fn().mockResolvedValue(hydrated)
    const resolve = jest.fn((name: string) => name === 'readSample' ? load : undefined)
    const inline = jest.fn()
    const worker = jest.fn()
    const bus = createEventBus({ resolve: resolve as never })
    bus.registerModuleSubscribers([
      { id: 'inline', event, persistent: false, handler: inline },
      { id: 'worker', event, persistent: true, handler: worker },
    ])

    await bus.emit(event, reference, { ...scope, persistent: true })
    expect(inline).toHaveBeenCalledWith(hydrated, expect.objectContaining(scope))
    expect(worker).not.toHaveBeenCalled()
    const jobs = readQueuedJobs()
    expect(jobs).toHaveLength(1)
    expect(JSON.stringify(jobs)).not.toContain('only-for-subscribers')
    expect(jobs[0].payload).toMatchObject({ event, payload: reference, options: scope })
    const job = jobs[0].payload as { payload: typeof reference; options: typeof scope }
    load.mockRejectedValueOnce(new Error('temporarily unavailable'))
    await expect(bus.dispatchQueued(event, job.payload, job.options)).resolves.toMatchObject([
      { subscriberId: 'worker', ok: false },
    ])
    expect(worker).not.toHaveBeenCalled()
    await expect(bus.dispatchQueued(event, job.payload, job.options)).resolves.toEqual([
      { subscriberId: 'worker', ok: true },
    ])
    expect(worker).toHaveBeenCalledWith(hydrated, expect.objectContaining(scope))
    expect(load).toHaveBeenCalledTimes(3)
    expect(job.payload).toStrictEqual(reference)
  })

  test('flag unset (default on): a persistent subscriber is skipped inline', async () => {
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      makeSub('persistent-sub', 'demo', true, calls),
      makeSub('ephemeral-sub', 'demo', false, calls),
    ])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    // Default-on: the persistent subscriber is deferred to the worker; only the
    // ephemeral subscriber runs inline.
    expect(calls).toEqual(['ephemeral-sub'])
    expect(readQueuedJobs()[0].payload).toMatchObject({ persistentDeliveredInline: false })
  })

  test('flag explicitly OFF (legacy opt-out): a persistent subscriber still runs inline', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([makeSub('persistent-sub', 'demo', true, calls)])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    // Explicit opt-out: subscribers run inline. Not dual-dispatch - the queued job
    // carries the stamp, so a worker draining the queue skips it.
    expect(calls).toEqual(['persistent-sub'])
    expect(readQueuedJobs()[0].payload).toMatchObject({ persistentDeliveredInline: true })
  })

  test('flag OFF: a failed inline persistent subscriber leaves the job unstamped for the worker', async () => {
    // Inline delivery logs-and-continues, so a persistent subscriber that throws
    // there gets no retry of its own. Stamping the job would strand it: the
    // worker would skip a job whose only run failed, silently downgrading
    // persistent delivery to at-most-once. Leaving it unstamped hands the retry
    // back to the queue.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'boom', event: 'demo', persistent: true, handler: () => { throw new Error('downstream down') } },
    ])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    expect(readQueuedJobs()[0].payload).toMatchObject({ persistentDeliveredInline: false })
  })

  test('flag OFF: a failed EPHEMERAL subscriber does not unstamp the job', async () => {
    // Ephemeral subscribers are never worker-dispatched, so their failure must
    // not hand the job to the worker - that would re-run the persistent ones.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'ephemeral-boom', event: 'demo', persistent: false, handler: () => { throw new Error('nope') } },
      makeSub('persistent-ok', 'demo', true, calls),
    ])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    expect(calls).toEqual(['persistent-ok'])
    expect(readQueuedJobs()[0].payload).toMatchObject({ persistentDeliveredInline: true })
  })

  test('flag ON: a persistent subscriber is skipped inline (deferred to the worker)', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      makeSub('persistent-sub', 'demo', true, calls),
      makeSub('ephemeral-sub', 'demo', false, calls),
    ])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    // Only the ephemeral subscriber runs inline; the persistent one is dispatched
    // by the events worker from the queue, so it is skipped here.
    expect(calls).toEqual(['ephemeral-sub'])
  })

  test('flag ON: a non-persistent emit still delivers persistent subscribers inline', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([makeSub('persistent-sub', 'demo', true, calls)])

    // Non-persistent emit is never enqueued, so inline delivery is the only path.
    await bus.emit('demo', { a: 1 })

    expect(calls).toEqual(['persistent-sub'])
  })

  test.each(['true', 'false'])('queues persistent login subscribers once with single delivery %s', async (mode) => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = mode
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    const eventId = 'auth.login.success'
    const payload = { attemptId: '271ca2db-e131-402a-9153-99c540a37c48' }
    bus.registerModuleSubscribers([
      makeSub('persistent-sub', eventId, true, calls),
      makeSub('ephemeral-sub', eventId, false, calls),
    ])

    await bus.emit(eventId, payload, { persistent: true, skipPersistentSubscribersInline: true })

    expect(calls).toEqual(['ephemeral-sub'])
    expect(readQueuedJobs()).toHaveLength(1)
    expect(readQueuedJobs()[0].payload).toMatchObject({ event: eventId, payload, persistentDeliveredInline: false })
    await bus.dispatchQueued(eventId, payload)
    expect(calls).toEqual(['ephemeral-sub', 'persistent-sub'])
  })

  test('an opt-in non-persistent probe skips persistent subscribers inline', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      makeSub('persistent-sub', 'demo', true, calls),
      makeSub('ephemeral-sub', 'demo', false, calls),
    ])

    await bus.emit('demo', { a: 1 }, {
      persistent: false,
      skipPersistentSubscribersInline: true,
    })

    expect(calls).toEqual(['ephemeral-sub'])
  })

  test('flag ON: persistent emit is still enqueued for the worker', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([makeSub('persistent-sub', 'demo', true, calls)])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    expect(calls).toEqual([])
    const list = readQueuedJobs()
    expect(Array.isArray(list)).toBe(true)
    expect(list.length).toBeGreaterThanOrEqual(1)
    expect(list[0].payload).toMatchObject({ persistentDeliveredInline: false })
  })

  test('flag ON: the queued job keeps the trusted scope from the emit options', async () => {
    // The worker is the sole dispatcher for persistent subscribers here, and it
    // builds the subscriber context from the job's `options` alone. If enqueue
    // dropped them, every wildcard persistent subscriber would receive a
    // null-scoped context and bail out before matching.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    const queuePath = path.join(path.resolve('.mercato/queue', 'events'), 'queue.json')
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([makeSub('persistent-sub', 'demo', true, calls)])

    await bus.emit('demo', { a: 1 }, { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' })

    const list = JSON.parse(fs.readFileSync(queuePath, 'utf8'))
    expect(list[0].payload).toMatchObject({
      event: 'demo',
      options: { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    })
  })
})

/**
 * Regression coverage for the onboarding stall: `enqueueQueryIndexRebuild` emits
 * a persistent `query_index.reindex` with `deliverInline: false` so the heavy
 * rebuild runs solely in the events worker, never inline in the onboarding
 * request. A bare `{ persistent: true }` dual-dispatches and ran the reindex
 * inline (reusing the request's committed em), which is exactly the bug.
 */
describe('Event bus enqueue-only persistent emit (deliverInline: false)', () => {
  const origCwd = process.cwd()
  const origFlag = process.env.OM_EVENTS_SINGLE_DELIVERY
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'events-enqueue-only-'))
    process.chdir(tmp)
    delete process.env.QUEUE_STRATEGY
    delete process.env.EVENTS_STRATEGY
    // Prove the skip is driven by deliverInline, not the single-delivery flag.
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
  })

  afterEach(() => {
    process.chdir(origCwd)
    if (origFlag === undefined) delete process.env.OM_EVENTS_SINGLE_DELIVERY
    else process.env.OM_EVENTS_SINGLE_DELIVERY = origFlag
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  function pushHandler(id: string, event: string, persistent: boolean, sink: string[]): SubscriberDescriptor {
    return { id, event, persistent, handler: () => { sink.push(id) } }
  }

  test('skips inline delivery of every subscriber but still enqueues for the worker', async () => {
    const queuePath = path.join(path.resolve('.mercato/queue', 'events'), 'queue.json')
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      pushHandler('persistent-sub', 'query_index.reindex', true, calls),
      pushHandler('ephemeral-sub', 'query_index.reindex', false, calls),
    ])

    await bus.emit('query_index.reindex', { entityType: 'catalog:product' }, { persistent: true, deliverInline: false })

    // Nothing ran inline — the worker is the sole dispatcher.
    expect(calls).toEqual([])
    const list = JSON.parse(fs.readFileSync(queuePath, 'utf8'))
    expect(Array.isArray(list)).toBe(true)
    expect(list.length).toBeGreaterThanOrEqual(1)
    // Enqueue-only never delivers inline, so the worker must still dispatch it
    // even though this process has no worker-availability signal.
    expect(list[0].payload).toMatchObject({ persistentDeliveredInline: false })
  })

  test('deliverInline: false has no effect on a non-persistent emit', async () => {
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([pushHandler('sub', 'demo', false, calls)])

    // Not persistent → nothing is enqueued, so inline is the only path and runs.
    await bus.emit('demo', { a: 1 }, { deliverInline: false })

    expect(calls).toEqual(['sub'])
  })

  test('deliverInline unset under explicit opt-out preserves inline delivery', async () => {
    // Isolate the deliverInline default from the single-delivery default by
    // explicitly opting out: a persistent emit with deliverInline unset still
    // runs inline.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const calls: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([pushHandler('persistent-sub', 'demo', true, calls)])

    await bus.emit('demo', { a: 1 }, { persistent: true })

    expect(calls).toEqual(['persistent-sub'])
  })
})
