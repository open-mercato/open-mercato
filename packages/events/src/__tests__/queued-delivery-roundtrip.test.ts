import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { recordEventCausation } from '@open-mercato/shared/lib/events/causation'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createQueue } from '@open-mercato/queue/factory'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { createEventBus } from '@open-mercato/events/index'
import handle from '@open-mercato/events/modules/events/workers/events.worker'
import type { EventBus } from '@open-mercato/events/types'

/**
 * Full round trip: persistent emit -> local file queue -> events worker -> subscriber,
 * in a process where the CLI module registry was NEVER registered.
 *
 * That is the exact shape of the bug this suite pins. The worker used to build its
 * subscriber map from `getCliModules()`, which only the `mercato` bin populates, so
 * this round trip ended with the job marked COMPLETED and the subscriber never run -
 * silently, because the bus had already skipped it inline under single-delivery.
 */
describe('queued persistent delivery round trip (no CLI module registry)', () => {
  const origCwd = process.cwd()
  const origExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER
  const origFlag = process.env.OM_EVENTS_SINGLE_DELIVERY
  const origStrategy = process.env.QUEUE_STRATEGY
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'events-roundtrip-'))
    process.chdir(tmp)
    process.env.OM_EVENTS_EXTERNAL_WORKER = 'true'
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    delete process.env.QUEUE_STRATEGY
  })

  afterEach(() => {
    process.chdir(origCwd)
    if (origExternalWorker === undefined) {
      delete process.env.OM_EVENTS_EXTERNAL_WORKER
    }
    else {
      process.env.OM_EVENTS_EXTERNAL_WORKER = origExternalWorker
    }
    if (origFlag === undefined) {
      delete process.env.OM_EVENTS_SINGLE_DELIVERY
    }
    else {
      process.env.OM_EVENTS_SINGLE_DELIVERY = origFlag
    }
    if (origStrategy === undefined) {
      delete process.env.QUEUE_STRATEGY
    }
    else {
      process.env.QUEUE_STRATEGY = origStrategy
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  function readQueuedJobs(): Array<{ id: string; payload: unknown }> {
    const queueFile = path.join(path.resolve('.mercato/queue', 'events'), 'queue.json')
    return JSON.parse(fs.readFileSync(queueFile, 'utf8'))
  }

  // Mirrors the context `createPerJobWorkerHandler` builds: `resolve` bound to a
  // per-job request container that carries the bootstrapped event bus.
  function workerContext(bus: EventBus) {
    return {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'events',
      resolve: <T = unknown>(name: string): T => {
        if (name === 'eventBus') {
          return bus as unknown as T
        }
        throw new Error(`No mock for ${name}`)
      },
    }
  }

  it.each([undefined, 'duplicate'])('exhausts the original job for ambiguous subscriber id %s', async (id) => {
    const bus = createEventBus({ resolve: () => { throw new Error('[internal] Unexpected resolution') } })
    const success = jest.fn()
    const failure = jest.fn(async () => { throw new Error('delivery failure') })
    bus.on('user.created', success, { persistent: true, id })
    bus.on('user.created', failure, { persistent: true, id })
    const queue = createQueue<Parameters<typeof handle>[0]['payload']>('events', 'local')
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now')
    try {
      await bus.emit('user.created', {}, { persistent: true })
      const [original] = readQueuedJobs()
      for (let attempt = 1; attempt <= 3; attempt++) {
        clock.mockReturnValue(now + attempt * 60_000)
        const result = await queue.process(
          (job, context) => handle(job, { ...context, resolve: workerContext(bus).resolve }),
          { limit: 1 },
        )
        expect(result).toMatchObject({ failed: 1, lastJobId: original.id })
      }
      expect(await queue.getJobCounts()).toMatchObject({ failed: 1, waiting: 0, completed: 0 })
      expect(success).toHaveBeenCalledTimes(3)
      expect(failure).toHaveBeenCalledTimes(3)
    } finally {
      clock.mockRestore()
      await queue.close()
    }
  })

  it('reports the isolated failure even if its targeted retry succeeds', async () => {
    const bus = createEventBus({ resolve: () => { throw new Error('[internal] Unexpected resolution') } })
    const success = jest.fn()
    const flaky = jest.fn().mockRejectedValueOnce(new Error('sensitive subscriber error'))
    bus.on('user.created', success, { id: 'success', persistent: true })
    bus.on('user.created', flaky, { id: 'flaky', persistent: true })
    const queue = createQueue<Parameters<typeof handle>[0]['payload']>('events', 'local')
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      await bus.emit('user.created', { data: 'private' }, { persistent: true })
      const processNext = () => queue.process(
        (job, context) => handle(job, { ...context, resolve: workerContext(bus).resolve }),
        { limit: 1 },
      )
      expect(await processNext()).toMatchObject({ processed: 1 })
      expect(report).toHaveBeenCalledWith(
        new Error('[internal] Isolated event subscriber failed'),
        {
          module: 'events',
          code: 'events.subscriber_failed',
          attributes: { event: 'user.created', subscriberId: 'flaky' },
        },
      )
      expect(await processNext()).toMatchObject({ processed: 1 })
      expect(success).toHaveBeenCalledTimes(1)
      expect(flaky).toHaveBeenCalledTimes(2)
      expect(await queue.getJobCounts()).toMatchObject({ completed: 2, waiting: 0, failed: 0 })
    } finally {
      unregister()
      await queue.close()
    }
  })

  it('carries causation to a queued subscriber without affecting a second request in the same organization', async () => {
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    const seen: unknown[] = []
    bus.registerModuleSubscribers([{
      id: 'events:causation',
      event: '*',
      persistent: true,
      handler: (_payload, context) => { seen.push(context.causation) },
    }])
    const scope = { tenantId: 't1', organizationId: 'o1' }
    const source = { ...scope, depth: 1, chain: ['example'] }
    const emit = () => bus.emit('customers.deal.won', { id: 'deal-9' }, { ...scope, persistent: true })
    await runInOwnedRequestScope(async () => {
      recordEventCausation(source)
      await emit()
    })
    await runInOwnedRequestScope(emit)
    const jobs = readQueuedJobs()
    expect(jobs).toHaveLength(2)
    for (const job of jobs) await handle(job as never, workerContext(bus) as never)
    expect(seen).toEqual([source, undefined])
  })

  it('delivers a wildcard persistent subscriber that inline delivery deliberately skipped', async () => {
    const ran: Array<{ event?: string; payload: unknown; tenantId?: string | null }> = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      {
        id: 'webhooks:outbound-dispatch',
        event: '*',
        persistent: true,
        handler: (payload, ctx) => {
          ran.push({ event: ctx.eventName, payload, tenantId: ctx.tenantId })
        },
      },
    ])

    await bus.emit('customers.deal.won', { id: 'deal-9' }, { persistent: true, tenantId: 't1' })

    // Single-delivery intends the inline skip; the worker is the sole dispatcher.
    expect(ran).toEqual([])

    const jobs = readQueuedJobs()
    expect(jobs).toHaveLength(1)

    await handle(jobs[0] as never, workerContext(bus) as never)

    expect(ran).toEqual([
      { event: 'customers.deal.won', payload: { id: 'deal-9' }, tenantId: 't1' },
    ])
  })

  it('fails the job loudly when the worker container carries no event bus', async () => {
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'sub', event: '*', persistent: true, handler: () => {} },
    ])

    await bus.emit('customers.deal.won', { id: 'deal-9' }, { persistent: true })
    const [job] = readQueuedJobs()

    const contextWithoutBus = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'events',
      resolve: <T = unknown>(name: string): T => { throw new Error(`No mock for ${name}`) },
    }

    await expect(handle(job as never, contextWithoutBus as never)).rejects.toThrow(
      /no "eventBus" in the job container/,
    )
  })

  it('does not re-run subscribers the emitting process already delivered inline', async () => {
    // Explicit opt-out: the producer delivers inline and stamps the job, so a
    // worker draining the queue must skip it.
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const ran: string[] = []
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'sub', event: 'customers.deal.won', persistent: true, handler: () => { ran.push('sub') } },
    ])

    await bus.emit('customers.deal.won', { id: 'deal-9' }, { persistent: true })
    expect(ran).toEqual(['sub'])

    const [job] = readQueuedJobs()
    await handle(job as never, workerContext(bus) as never)

    expect(ran).toEqual(['sub'])
  })

  it('fails the job when a subscriber rejects with an undefined reason', async () => {
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      { id: 'silent', event: '*', persistent: true, handler: () => { throw undefined } },
    ])

    await bus.emit('customers.deal.won', { id: 'deal-9' }, { persistent: true })
    const [job] = readQueuedJobs()

    await expect(handle(job as never, workerContext(bus) as never)).rejects.toThrow(
      '[internal] 1/1 subscriber(s) failed for event "customers.deal.won": silent',
    )
  })

  it('surfaces a failing subscriber so the queue retries the job', async () => {
    const bus = createEventBus({ resolve: ((name: string) => name) as never })
    bus.registerModuleSubscribers([
      {
        id: 'flaky',
        event: '*',
        persistent: true,
        handler: () => { throw new Error('downstream unavailable') },
      },
    ])

    await bus.emit('customers.deal.won', { id: 'deal-9' }, { persistent: true })
    const [job] = readQueuedJobs()

    await expect(handle(job as never, workerContext(bus) as never)).rejects.toThrow(
      '[internal] 1/1 subscriber(s) failed for event "customers.deal.won": flaky',
    )
  })
})
