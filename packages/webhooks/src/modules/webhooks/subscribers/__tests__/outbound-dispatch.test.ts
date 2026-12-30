import type { EntityManager } from '@mikro-orm/postgresql'
import handler from '../outbound-dispatch'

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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/modules/events', () => ({
  getDeclaredEvents: jest.fn(),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../../lib/delivery', () => ({
  createWebhookDelivery: jest.fn(),
  emitWebhookDeliveryEnqueued: jest.fn(async () => undefined),
}))
jest.mock('../../lib/queue', () => ({
  enqueueWebhookDelivery: jest.fn(),
}))

jest.mock('../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: jest.fn(),
}))

import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getDeclaredEvents } from '@open-mercato/shared/modules/events'
import { createLogger } from '@open-mercato/shared/lib/logger'

const dispatchLoggerError = createLogger('webhooks').error as jest.Mock
import { createWebhookDelivery, emitWebhookDeliveryEnqueued } from '../../lib/delivery'
import { enqueueWebhookDelivery } from '../../lib/queue'
import { isWebhookIntegrationEnabled } from '../../lib/integration-state'

function createDispatchEntityManagers() {
  const webhookEm = {
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  const handlerEm = {
    fork: jest.fn(() => webhookEm),
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  const rootEm = {
    fork: jest.fn(() => handlerEm),
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager

  return { rootEm, handlerEm, webhookEm }
}

describe('staff sign-in webhooks', () => {
  const attemptId = 'fbcf2f20-e9af-463e-aaf2-5df93274fb41'
  const tenantId = 'tenant'
  const organizationId = 'org'
  const payload = { tenantId, organizationId, attemptId }
  const eventName = 'auth.login.success'

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getDeclaredEvents).mockReturnValue([])
  })

  test('requires trusted organization scope before resolving subscriptions', async () => {
    const resolve = jest.fn()
    await handler(payload, { resolve, eventName, tenantId, organizationId: null })
    expect(resolve).not.toHaveBeenCalled()
  })

  test.each([{ tenantId: 'other-tenant' }, { organizationId: 'other-org' }])(
    'rejects a sign-in attempt when its scope differs from the event context (%j)',
    async (mismatch) => {
      const resolve = jest.fn()
      await handler({ ...payload, ...mismatch }, { resolve, eventName, tenantId, organizationId })
      expect(resolve).not.toHaveBeenCalled()
    },
  )

  test('reuses the same scoped delivery when a durable event is replayed', async () => {
    const webhook = { id: 'webhook', tenantId, organizationId, subscribedEvents: [eventName] }
    const transaction = { execute: jest.fn() }
    const webhookEm = { transactional: async (work: (em: typeof transaction) => Promise<unknown>) => work(transaction) }
    const em = { fork: () => ({ fork: () => webhookEm }) }
    const context = { eventName, tenantId, organizationId, resolve: <Result,>() => em as unknown as Result }
    const delivery = { id: 'delivery', tenantId, organizationId, status: 'pending' } as Awaited<ReturnType<typeof createWebhookDelivery>>
    jest.mocked(getDeclaredEvents).mockReturnValue([])
    jest.mocked(findWithDecryption).mockResolvedValue([webhook])
    jest.mocked(isWebhookIntegrationEnabled).mockResolvedValue(true)
    jest.mocked(createWebhookDelivery).mockResolvedValue(delivery)
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...delivery, status: 'sent' })

    await handler(payload, context)
    await handler(payload, context)

    expect(createWebhookDelivery).toHaveBeenCalledTimes(1)
    expect(createWebhookDelivery).toHaveBeenCalledWith(expect.objectContaining({ messageId: `msg_sign_in_${attemptId}`, emitEvent: false }))
    expect(emitWebhookDeliveryEnqueued).toHaveBeenCalledTimes(1)
    expect(emitWebhookDeliveryEnqueued).toHaveBeenCalledWith(delivery)
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(1)
    expect(enqueueWebhookDelivery).toHaveBeenCalledWith({ deliveryId: 'delivery', tenantId, organizationId })
  })

  test('does not emit webhooks.delivery.enqueued when the sign-in transaction rolls back (WHK-18)', async () => {
    const webhook = { id: 'webhook', tenantId, organizationId, subscribedEvents: [eventName] }
    const transaction = { execute: jest.fn() }
    const webhookEm = {
      transactional: async (work: (em: typeof transaction) => Promise<unknown>) => {
        await work(transaction)
        throw new Error('commit failed')
      },
    }
    const em = { fork: () => ({ fork: () => webhookEm }) }
    const context = { eventName, tenantId, organizationId, resolve: <Result,>() => em as unknown as Result }
    jest.mocked(getDeclaredEvents).mockReturnValue([])
    jest.mocked(findWithDecryption).mockResolvedValue([webhook])
    jest.mocked(isWebhookIntegrationEnabled).mockResolvedValue(true)
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
    jest.mocked(createWebhookDelivery).mockResolvedValueOnce({ id: 'delivery', tenantId, organizationId, status: 'pending' } as never)

    await expect(handler(payload, context)).rejects.toThrow('Failed to queue a sign-in webhook delivery')

    expect(emitWebhookDeliveryEnqueued).not.toHaveBeenCalled()
    expect(enqueueWebhookDelivery).not.toHaveBeenCalled()
  })
})

describe('webhooks outbound dispatch subscriber', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  beforeEach(() => {
    ;(getDeclaredEvents as jest.Mock).mockReturnValue([])
  })

  it('uses the event bus eventName for wildcard subscribers and schedules matching webhook deliveries', async () => {
    const { rootEm, handlerEm, webhookEm } = createDispatchEntityManagers()

    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      {
        id: 'webhook-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        subscribedEvents: ['catalog.product.deleted'],
      },
    ])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock).mockResolvedValue({
      id: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      {
        id: 'product-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        eventName: 'catalog.product.deleted',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )

    expect(handlerEm.fork).toHaveBeenCalled()
    expect(createWebhookDelivery).toHaveBeenCalledWith(expect.objectContaining({
      em: webhookEm,
      eventId: 'catalog.product.deleted',
      payload: expect.objectContaining({
        id: 'product-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    }))
    expect(enqueueWebhookDelivery).toHaveBeenCalledWith({
      deliveryId: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it.each([undefined, null, '', '   '] as const)(
    'withholds outbound dispatch when trusted organizationId is missing or blank (%p)',
    async (organizationId) => {
      const { rootEm } = createDispatchEntityManagers()
      const resolve = jest.fn(<T,>(): T => rootEm as T)

      await handler(
        {
          id: 'product-1',
          tenantId: 'tenant-1',
          organizationId: 'org-from-payload',
        },
        {
          eventName: 'messages.message.email_sent',
          tenantId: 'tenant-1',
          organizationId,
          resolve,
        },
      )

      expect(resolve).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(createWebhookDelivery).not.toHaveBeenCalled()
      expect(enqueueWebhookDelivery).not.toHaveBeenCalled()
    },
  )

  it('filters out any webhook whose tenantId or organizationId does not match trusted scope', async () => {
    const { rootEm } = createDispatchEntityManagers()

    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      {
        id: 'webhook-matching',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        subscribedEvents: ['messages.message.email_sent'],
      },
      {
        id: 'webhook-other-org',
        organizationId: 'org-2',
        tenantId: 'tenant-1',
        subscribedEvents: ['messages.message.email_sent'],
      },
      {
        id: 'webhook-other-tenant',
        organizationId: 'org-1',
        tenantId: 'tenant-2',
        subscribedEvents: ['messages.message.email_sent'],
      },
    ])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock).mockResolvedValue({
      id: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      { id: 'message-1', email: 'recipient@example.com' },
      {
        eventName: 'messages.message.email_sent',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )

    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(createWebhookDelivery).toHaveBeenCalledTimes(1)
    expect(createWebhookDelivery).toHaveBeenCalledWith(expect.objectContaining({
      webhook: expect.objectContaining({ id: 'webhook-matching' }),
    }))
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(1)
  })

  it('checks integration state once per organization when multiple webhooks match', async () => {
    const { rootEm, handlerEm } = createDispatchEntityManagers()

    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      {
        id: 'webhook-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        subscribedEvents: ['catalog.product.deleted'],
      },
      {
        id: 'webhook-2',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        subscribedEvents: ['catalog.product.deleted'],
      },
    ])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock)
      .mockResolvedValueOnce({
        id: 'delivery-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      .mockResolvedValueOnce({
        id: 'delivery-2',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      {
        id: 'product-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        eventName: 'catalog.product.deleted',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )

    expect(isWebhookIntegrationEnabled).toHaveBeenCalledTimes(1)
    expect(isWebhookIntegrationEnabled).toHaveBeenCalledWith(handlerEm, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(createWebhookDelivery).toHaveBeenCalledTimes(2)
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(2)
  })

  it('scopes the failed-delivery lookup to webhook tenantId and organizationId when enqueue throws', async () => {
    dispatchLoggerError.mockClear()

    try {
      const { rootEm, webhookEm } = createDispatchEntityManagers()

      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        {
          id: 'webhook-1',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          subscribedEvents: ['catalog.product.created'],
        },
      ])
      ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
      ;(createWebhookDelivery as jest.Mock).mockResolvedValue({
        id: 'delivery-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      ;(enqueueWebhookDelivery as jest.Mock).mockRejectedValue(new Error('Queue unavailable'))
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({
        id: 'delivery-1',
        status: 'pending',
        nextRetryAt: null,
      })

      await handler(
        { id: 'product-2', tenantId: 'tenant-1', organizationId: 'org-1' },
        {
          eventName: 'catalog.product.created',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resolve: <T,>(name: string): T => {
            if (name === 'em') return rootEm as T
            throw new Error(`Unexpected dependency: ${name}`)
          },
        },
      )

      expect(findOneWithDecryption).toHaveBeenCalledWith(
        webhookEm,
        expect.anything(),
        expect.objectContaining({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' }),
        undefined,
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      )
      expect(webhookEm.flush).toHaveBeenCalled()
      expect(dispatchLoggerError).toHaveBeenCalledWith(
        'Failed to enqueue outbound delivery',
        expect.objectContaining({
          webhookId: 'webhook-1',
          eventId: 'catalog.product.created',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          err: expect.objectContaining({ message: 'Queue unavailable' }),
        }),
      )
      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Queue unavailable' }),
        expect.objectContaining({
          module: 'webhooks',
          code: 'webhooks.outbound_enqueue_failed',
          attributes: expect.objectContaining({ webhookId: 'webhook-1', deliveryId: 'delivery-1' }),
        }),
      )
    } finally {
      dispatchLoggerError.mockClear()
    }
  })

  it('isolates cleanup flush failures during enqueue errors so sibling webhooks still dispatch (WHK-15)', async () => {
    const webhookEm1 = { flush: jest.fn(async () => { throw new Error('db gone') }) }
    const webhookEm2 = { flush: jest.fn(async () => undefined) }
    const handlerEm = {
      fork: jest.fn().mockReturnValueOnce(webhookEm1).mockReturnValueOnce(webhookEm2),
    }
    const rootEm = { fork: jest.fn(() => handlerEm) }

    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'webhook-1', organizationId: 'org-1', tenantId: 'tenant-1', subscribedEvents: ['catalog.product.created'] },
      { id: 'webhook-2', organizationId: 'org-1', tenantId: 'tenant-1', subscribedEvents: ['catalog.product.created'] },
    ])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock)
      .mockResolvedValueOnce({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' })
      .mockResolvedValueOnce({ id: 'delivery-2', tenantId: 'tenant-1', organizationId: 'org-1' })
    ;(enqueueWebhookDelivery as jest.Mock)
      .mockRejectedValueOnce(new Error('Queue down for 1'))
      .mockResolvedValueOnce('job-2')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({ id: 'delivery-1', status: 'pending' })

    await expect(handler(
      { id: 'product-3', tenantId: 'tenant-1', organizationId: 'org-1' },
      {
        eventName: 'catalog.product.created',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )).resolves.toBeUndefined()

    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'db gone' }),
      expect.objectContaining({ code: 'webhooks.outbound_enqueue_cleanup_failed' }),
    )
  })

  it('checks integration state before concurrent webhook dispatch for the scoped organization (WHK-18)', async () => {
    const { rootEm } = createDispatchEntityManagers()
    let activeChecks = 0
    let maxConcurrentChecks = 0
    let integrationCheckCompleted = false
    let deliveryStartedBeforeCheckCompleted = false

    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'w-1', organizationId: 'org-1', tenantId: 'tenant-1', subscribedEvents: ['catalog.product.created'] },
      { id: 'w-2', organizationId: 'org-1', tenantId: 'tenant-1', subscribedEvents: ['catalog.product.created'] },
      { id: 'w-other-org', organizationId: 'org-2', tenantId: 'tenant-1', subscribedEvents: ['catalog.product.created'] },
    ])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockImplementation(async () => {
      activeChecks += 1
      maxConcurrentChecks = Math.max(maxConcurrentChecks, activeChecks)
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeChecks -= 1
      integrationCheckCompleted = true
      return true
    })
    ;(createWebhookDelivery as jest.Mock).mockImplementation(async ({ webhook }) => {
      if (!integrationCheckCompleted) deliveryStartedBeforeCheckCompleted = true
      return {
        id: `d-${webhook.id}`,
        tenantId: webhook.tenantId,
        organizationId: webhook.organizationId,
      }
    })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-ok')

    await handler(
      { id: 'p-multi', tenantId: 'tenant-1', organizationId: 'org-1' },
      {
        eventName: 'catalog.product.created',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )

    expect(isWebhookIntegrationEnabled).toHaveBeenCalledTimes(1)
    expect(maxConcurrentChecks).toBe(1)
    expect(deliveryStartedBeforeCheckCompleted).toBe(false)
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(2)
    expect(enqueueWebhookDelivery).toHaveBeenCalledWith({
      deliveryId: 'd-w-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(enqueueWebhookDelivery).toHaveBeenCalledWith({
      deliveryId: 'd-w-2',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('does not crash when the event bus provides only ctx.resolve', async () => {
    const em = {
      fork: jest.fn(function fork() {
        return em
      }),
      findOne: jest.fn(),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    (findWithDecryption as jest.Mock).mockResolvedValue([])

    await expect(handler(
      {
        id: 'record-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        eventName: 'catalog.product.updated',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return em as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )).resolves.toBeUndefined()

    expect(findWithDecryption).toHaveBeenCalled()
  })

  it('skips application lifecycle events before resolving the entity manager', async () => {
    const resolve = jest.fn()

    await expect(handler(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        eventName: 'application.request.auth_resolved',
        resolve,
      },
    )).resolves.toBeUndefined()

    expect(resolve).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('skips declared events that are excluded from triggers before hitting the database', async () => {
    ;(getDeclaredEvents as jest.Mock).mockReturnValue([
      {
        id: 'sales.document.calculate.before',
        label: 'Before document calculate',
        excludeFromTriggers: true,
      },
    ])

    const resolve = jest.fn()

    await expect(handler(
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        eventName: 'sales.document.calculate.before',
        resolve,
      },
    )).resolves.toBeUndefined()

    expect(resolve).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('trusted scope (#2440): forwards ctx.tenantId/organizationId to the webhook lookup, not the payload copy', async () => {
    const { rootEm } = createDispatchEntityManagers()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    await handler(
      // Payload carries a different tenant than the trusted context — if the fix ever
      // regressed to reading payload again, this would scope the lookup to tenant-forged.
      { id: 'product-1', tenantId: 'tenant-forged', organizationId: 'org-forged' },
      {
        eventName: 'catalog.product.deleted',
        tenantId: 'tenant-trusted',
        organizationId: 'org-trusted',
        resolve: <T,>(name: string): T => {
          if (name === 'em') return rootEm as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
    )

    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-trusted', organizationId: 'org-trusted' }),
      expect.anything(),
      { tenantId: 'tenant-trusted', organizationId: 'org-trusted' },
    )
  })

  it('trusted scope (#2440): ignores payload-provided tenantId/organizationId when trusted scope is omitted', async () => {
    dispatchLoggerError.mockClear()
    const warn = (createLogger('webhooks').warn as jest.Mock)
    warn.mockClear()

    await handler(
      { id: 'product-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      {
        eventName: 'catalog.product.deleted',
        // No tenantId/organizationId on ctx: the event bus did not supply trusted scope
        // for this emission (e.g. an emitter that forgot to pass EmitOptions.tenantId).
        resolve: <T,>(_name: string): T => { throw new Error('should not be called') },
      },
    )

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      'Skipping outbound webhook dispatch: event carries a payload tenantId but no trusted scope',
      expect.objectContaining({ eventId: 'catalog.product.deleted' }),
    )
  })

  it('withholds dispatch when the trusted context contains a blank organization', async () => {
    const { rootEm } = createDispatchEntityManagers()
    const resolve = jest.fn(<T,>(): T => rootEm as T)
    const context = {
      eventName: 'catalog.product.deleted',
      tenantId: 'tenant-1',
      organizationId: '   ',
      resolve,
    }

    await handler({ id: 'product-1' }, context)

    expect(resolve).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('trusted scope (#2440): skips silently when neither trusted scope nor a payload tenantId is present', async () => {
    const warn = (createLogger('webhooks').warn as jest.Mock)
    warn.mockClear()

    await handler(
      { id: 'product-1' },
      {
        eventName: 'catalog.product.deleted',
        resolve: <T,>(_name: string): T => { throw new Error('should not be called') },
      },
    )

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('skips processing for internal query_index events', async () => {
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    await expect(handler(
      { id: 'record-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      {
        eventName: 'query_index.coverage.refresh',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: <T,>(_name: string): T => { throw new Error('should not be called') },
      },
    )).resolves.toBeUndefined()

    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})
