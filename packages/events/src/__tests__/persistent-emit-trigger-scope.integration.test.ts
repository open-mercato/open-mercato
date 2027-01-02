import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createQueue } from '@open-mercato/queue/factory'
import { createEventBus } from '@open-mercato/events/index'
import handleQueuedEvent from '@open-mercato/events/modules/events/workers/events.worker'
import type { EventBus, SubscriberContext } from '@open-mercato/events/types'

/**
 * Integration test verifying trusted tenant/organization scope propagation on
 * persistent emits across BOTH inline and queued worker dispatch paths (#5087):
 *
 * 1. Persistent emits carrying trusted `tenantId` & `organizationId` in emit
 *    options deliver non-null scoped context to wildcard (`*`) subscribers
 *    (mirroring `workflows:event-trigger` and `business_rules:crud-rule-trigger`).
 * 2. Tenant-wide persistent emits carrying `{ tenantId, organizationId: null }`
 *    preserve trusted `tenantId` while keeping `organizationId: null`.
 * 3. Persistent emits carrying scope ONLY in the payload (omitting emit options)
 *    still fail closed with `tenantId: null` and `organizationId: null`,
 *    preserving the security guard from #4963.
 */
describe('persistent emit trusted scope propagation through EventBus and events worker (#5087)', () => {
  const origCwd = process.cwd()
  const origExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER
  const origSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  const origStrategy = process.env.QUEUE_STRATEGY
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'events-scope-roundtrip-'))
    process.chdir(tmp)
    process.env.OM_EVENTS_EXTERNAL_WORKER = 'true'
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    delete process.env.QUEUE_STRATEGY
  })

  afterEach(() => {
    process.chdir(origCwd)
    if (origExternalWorker === undefined) delete process.env.OM_EVENTS_EXTERNAL_WORKER
    else process.env.OM_EVENTS_EXTERNAL_WORKER = origExternalWorker
    if (origSingleDelivery === undefined) delete process.env.OM_EVENTS_SINGLE_DELIVERY
    else process.env.OM_EVENTS_SINGLE_DELIVERY = origSingleDelivery
    if (origStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = origStrategy
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  function workerResolve(bus: EventBus) {
    return <T = unknown>(name: string): T => {
      if (name === 'eventBus') return bus as unknown as T
      throw new Error(`No mock for ${name}`)
    }
  }

  it('delivers trusted tenantId and organizationId to wildcard persistent subscribers via the events queue and fails closed on payload-only scope', async () => {
    const bus = createEventBus({ resolve: () => { throw new Error('[internal] Unexpected resolution') } })
    const observed: Array<{
      eventName?: string
      tenantId?: string | null
      organizationId?: string | null
      eventScope?: SubscriberContext['eventScope']
    }> = []

    bus.on('*', async (_payload, ctx) => {
      observed.push({
        eventName: ctx.eventName,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        eventScope: ctx.eventScope,
      })
    }, { id: 'test:wildcard-trigger', persistent: true })

    const queue = createQueue<Parameters<typeof handleQueuedEvent>[0]['payload']>('events', 'local')
    try {
      // 1. Org-scoped persistent emit with trusted options
      await bus.emit(
        'communication_channels.message.received',
        { id: 'msg-1', tenantId: 'tenant-1', organizationId: 'org-1' },
        { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      // 2. Tenant-wide persistent emit with explicit organizationId: null
      await bus.emit(
        'messages.message.scheduled',
        { messageId: 'msg-2', tenantId: 'tenant-1', organizationId: null },
        { persistent: true, tenantId: 'tenant-1', organizationId: null },
      )

      // 3. Untrusted payload-only scope (emit options omit tenantId/organizationId) -> must stay null
      await bus.emit(
        'webhooks.webhook.updated',
        { webhookId: 'wh-1', tenantId: 'forged-tenant', organizationId: 'forged-org' },
        { persistent: true },
      )

      // Single-delivery skips persistent subscribers inline; worker drains the queue.
      expect(observed).toHaveLength(0)

      const processed = await queue.process(
        (job, context) => handleQueuedEvent(job, { ...context, resolve: workerResolve(bus) }),
        { limit: 10 },
      )
      expect(processed).toMatchObject({ processed: 3, failed: 0 })

      expect(observed).toEqual([
        {
          eventName: 'communication_channels.message.received',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
        },
        {
          eventName: 'messages.message.scheduled',
          tenantId: 'tenant-1',
          organizationId: null,
          eventScope: { tenantId: 'tenant-1', organizationId: null },
        },
        {
          eventName: 'webhooks.webhook.updated',
          tenantId: null,
          organizationId: null,
          eventScope: undefined,
        },
      ])
    } finally {
      await queue.close()
    }
  })

  it('delivers trusted scope inline to wildcard subscribers when single-delivery is disabled and fails closed on payload-only scope', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const bus = createEventBus({ resolve: () => { throw new Error('[internal] Unexpected resolution') } })
    const inlineObserved: Array<{
      eventName?: string
      tenantId?: string | null
      organizationId?: string | null
      eventScope?: SubscriberContext['eventScope']
    }> = []

    bus.on('*', async (_payload, ctx) => {
      inlineObserved.push({
        eventName: ctx.eventName,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        eventScope: ctx.eventScope,
      })
    }, { id: 'test:wildcard-inline', persistent: true })

    await bus.emit(
      'communication_channels.push.registered',
      { channelId: 'ch-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    await bus.emit(
      'communication_channels.push.registered',
      { channelId: 'ch-2', tenantId: 'tenant-1', organizationId: null },
      { persistent: true, tenantId: 'tenant-1', organizationId: null },
    )
    await bus.emit(
      'communication_channels.push.registered',
      { channelId: 'ch-3', tenantId: 'forged-tenant', organizationId: 'forged-org' },
      { persistent: true },
    )

    expect(inlineObserved).toEqual([
      {
        eventName: 'communication_channels.push.registered',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      },
      {
        eventName: 'communication_channels.push.registered',
        tenantId: 'tenant-1',
        organizationId: null,
        eventScope: { tenantId: 'tenant-1', organizationId: null },
      },
      {
        eventName: 'communication_channels.push.registered',
        tenantId: null,
        organizationId: null,
        eventScope: undefined,
      },
    ])
  })
})
