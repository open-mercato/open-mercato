import type { EntityManager } from '@mikro-orm/postgresql'
import { createCacheService, type CacheStrategy } from '@open-mercato/cache'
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
  getDeclaredEvents: jest.fn(() => []),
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

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createWebhookDelivery } from '../../lib/delivery'
import { enqueueWebhookDelivery } from '../../lib/queue'
import { isWebhookIntegrationEnabled } from '../../lib/integration-state'

function createForkableEntityManager(): EntityManager {
  const em = {
    fork: jest.fn(function fork() {
      return em
    }),
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  return em
}

function createContext(
  em: EntityManager,
  cache?: CacheStrategy | null,
  eventName = 'catalog.product.deleted',
  tenantId: string | null = 'tenant-1',
  organizationId: string | null = 'org-1',
) {
  const resolve = jest.fn(<T,>(name: string): T => {
    if (name === 'em') return em as T
    if (name === 'cache') {
      if (cache === null) throw new Error('cache unavailable')
      return cache as T
    }
    throw new Error(`Unexpected dependency: ${name}`)
  })
  // Trusted scope (#2440): outbound-dispatch reads tenantId/organizationId from here, not
  // from payload, so every context in this suite must carry it like the real event bus does.
  return { eventName, resolve, tenantId, organizationId }
}

describe('webhooks outbound dispatch subscriber - subscription cache', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_WEBHOOKS_SUBSCRIPTION_CACHE_TTL_MS
  })

  it('queries the database once for zero active webhooks and reuses the cached empty list', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    const payload = { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' }
    await handler(payload, createContext(em, cache))
    await handler(payload, createContext(em, cache))

    expect(findWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('does not resolve or fork an entity manager on the cached zero-webhook path', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    const payload = { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' }
    await handler(payload, createContext(em, cache))
    expect(em.fork).toHaveBeenCalledTimes(1)

    const secondContext = createContext(em, cache)
    await handler(payload, secondContext)

    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(secondContext.resolve).not.toHaveBeenCalledWith('em')
  })

  it('does not resolve or fork an entity manager when the cached list has no matching pattern', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([
      { id: 'webhook-1', tenantId: 'tenant-1', organizationId: 'org-1', subscribedEvents: ['catalog.product.created'] },
    ])

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.created'),
    )
    expect(em.fork).toHaveBeenCalledTimes(1)

    const secondContext = createContext(em, cache, 'catalog.product.deleted')
    await handler({ id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' }, secondContext)

    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(secondContext.resolve).not.toHaveBeenCalledWith('em')
  })

  it('does not hit the database for a cached non-matching subscribedEvents pattern', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([
      { id: 'webhook-1', tenantId: 'tenant-1', organizationId: 'org-1', subscribedEvents: ['catalog.product.created'] },
    ])

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.created'),
    )
    expect(findWithDecryption).toHaveBeenCalledTimes(1)

    await handler(
      { id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )

    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(createWebhookDelivery).not.toHaveBeenCalled()
  })

  it('loads matching webhooks by id and creates a delivery on a cache hit', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    const fullWebhook = {
      id: 'webhook-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      subscribedEvents: ['catalog.product.deleted'],
    }

    ;(findWithDecryption as jest.Mock)
      .mockResolvedValueOnce([fullWebhook])
      .mockResolvedValueOnce([fullWebhook])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock).mockResolvedValue({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )
    await handler(
      { id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(findWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      expect.objectContaining({ id: { $in: ['webhook-1'] } }),
      {},
      expect.objectContaining({ tenantId: 'tenant-1' }),
    )
    expect(createWebhookDelivery).toHaveBeenCalledTimes(2)
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(2)
  })

  it('re-queries the database after the invalidation event runs', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    const payload = { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' }
    await handler(payload, createContext(em, cache))
    expect(findWithDecryption).toHaveBeenCalledTimes(1)

    await handler(payload, createContext(em, cache))
    expect(findWithDecryption).toHaveBeenCalledTimes(1)

    await handler(
      { id: 'webhook-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'webhooks.webhook.created'),
    )

    await handler(payload, createContext(em, cache))
    expect(findWithDecryption).toHaveBeenCalledTimes(2)
  })

  it('never serves one tenant cached list to another tenant', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    ;(findWithDecryption as jest.Mock)
      .mockResolvedValueOnce([
        { id: 'webhook-1', tenantId: 'tenant-1', organizationId: 'org-1', subscribedEvents: ['catalog.product.deleted'] },
      ])
      .mockResolvedValueOnce([])

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )
    await handler(
      { id: 'p2', tenantId: 'tenant-2', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted', 'tenant-2', 'org-1'),
    )

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect((findWithDecryption as jest.Mock).mock.calls[1][2]).toEqual(
      expect.objectContaining({ tenantId: 'tenant-2' }),
    )
  })

  it('never reads or writes the cache when OM_WEBHOOKS_SUBSCRIPTION_CACHE_TTL_MS=0', async () => {
    process.env.OM_WEBHOOKS_SUBSCRIPTION_CACHE_TTL_MS = '0'

    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })
    const getSpy = jest.spyOn(cache, 'get')
    const setSpy = jest.spyOn(cache, 'set')

    const fullWebhook = {
      id: 'webhook-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      subscribedEvents: ['catalog.product.deleted'],
    }

    ;(findWithDecryption as jest.Mock).mockResolvedValue([fullWebhook])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock).mockResolvedValue({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )
    await handler(
      { id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, cache, 'catalog.product.deleted'),
    )

    expect(getSpy).not.toHaveBeenCalled()
    expect(setSpy).not.toHaveBeenCalled()
    expect(findWithDecryption).toHaveBeenCalledTimes(2)
  })

  it('falls back to the uncached query and still dispatches when the cache is unavailable', async () => {
    const em = createForkableEntityManager()

    const fullWebhook = {
      id: 'webhook-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      subscribedEvents: ['catalog.product.deleted'],
    }

    ;(findWithDecryption as jest.Mock).mockResolvedValue([fullWebhook])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock).mockResolvedValue({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, null, 'catalog.product.deleted'),
    )
    await handler(
      { id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' },
      createContext(em, null, 'catalog.product.deleted'),
    )

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(createWebhookDelivery).toHaveBeenCalledTimes(2)
    expect(enqueueWebhookDelivery).toHaveBeenCalledTimes(2)
  })

  it('never reads or writes the subscription cache when organizationId is absent', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })
    const getSpy = jest.spyOn(cache, 'get')
    const setSpy = jest.spyOn(cache, 'set')

    await handler(
      { id: 'msg-1', email: 'recipient@example.com', tenantId: 'tenant-1' },
      createContext(em, cache, 'messages.message.email_sent', 'tenant-1', null),
    )

    expect(getSpy).not.toHaveBeenCalled()
    expect(setSpy).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(createWebhookDelivery).not.toHaveBeenCalled()
  })

  it('isolates cached subscriptions between organizations in the same tenant', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })

    const orgAWebhook = {
      id: 'webhook-org-a',
      tenantId: 'tenant-1',
      organizationId: 'org-a',
      subscribedEvents: ['messages.message.email_sent'],
    }
    const orgBWebhook = {
      id: 'webhook-org-b',
      tenantId: 'tenant-1',
      organizationId: 'org-b',
      subscribedEvents: ['messages.message.email_sent'],
    }

    ;(findWithDecryption as jest.Mock)
      .mockResolvedValueOnce([orgAWebhook])
      .mockResolvedValueOnce([orgBWebhook])
      .mockResolvedValueOnce([orgBWebhook])
    ;(isWebhookIntegrationEnabled as jest.Mock).mockResolvedValue(true)
    ;(createWebhookDelivery as jest.Mock)
      .mockImplementation(async ({ webhook }) => ({
        id: `delivery-${webhook.id}`,
        tenantId: webhook.tenantId,
        organizationId: webhook.organizationId,
      }))
    ;(enqueueWebhookDelivery as jest.Mock).mockResolvedValue('job-1')

    await handler(
      { id: 'm1', email: 'a@example.com' },
      createContext(em, cache, 'messages.message.email_sent', 'tenant-1', 'org-a'),
    )
    await handler(
      { id: 'm2', email: 'b@example.com' },
      createContext(em, cache, 'messages.message.email_sent', 'tenant-1', 'org-b'),
    )
    await handler(
      { id: 'm3', email: 'b2@example.com' },
      createContext(em, cache, 'messages.message.email_sent', 'tenant-1', 'org-b'),
    )

    expect(findWithDecryption).toHaveBeenNthCalledWith(
      1,
      em,
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-a' }),
      {},
      { tenantId: 'tenant-1', organizationId: 'org-a' },
    )
    expect(findWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-b' }),
      {},
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
    expect(findWithDecryption).toHaveBeenNthCalledWith(
      3,
      em,
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-b',
        id: { $in: ['webhook-org-b'] },
      }),
      {},
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
    expect(jest.mocked(createWebhookDelivery).mock.calls.map(([input]) => input.webhook.id)).toEqual([
      'webhook-org-a',
      'webhook-org-b',
      'webhook-org-b',
    ])
  })

  it('ignores cached entries belonging to another organization even if the cache bucket is polluted', async () => {
    const em = createForkableEntityManager()
    const cache = createCacheService({ strategy: 'memory' })
    const { setCachedActiveWebhooks } = await import('../../lib/subscription-cache')

    await setCachedActiveWebhooks(
      cache,
      'tenant-1',
      'org-a',
      [
        {
          id: 'webhook-org-b',
          tenantId: 'tenant-1',
          organizationId: 'org-b',
          subscribedEvents: ['messages.message.email_sent'],
        },
      ],
      60_000,
    )

    await handler(
      { id: 'm1', email: 'a@example.com' },
      createContext(em, cache, 'messages.message.email_sent', 'tenant-1', 'org-a'),
    )

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(createWebhookDelivery).not.toHaveBeenCalled()
  })
})
