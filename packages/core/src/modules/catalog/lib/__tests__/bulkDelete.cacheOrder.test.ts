/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import { CommandBus, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { buildCollectionTags, buildRecordTag } from '@open-mercato/shared/lib/crud/cache'
import { deleteCatalogProductsWithProgress } from '../bulkDelete'

jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrl: jest.fn(),
}))

/**
 * Regression test for #15156:
 * With ENABLE_CRUD_API_CACHE=true and "All organizations" selected, the product
 * list is cached under the `org:null:collection` tag (and per-record tags).
 * When `deleteCatalogProductsWithProgress` runs, each `catalog.products.delete`
 * command must invalidate the CRUD cache BEFORE `catalog.product.deleted` is
 * broadcast, so the list's event-driven reload never receives a stale cache hit.
 */
describe('deleteCatalogProductsWithProgress — cache invalidation precedes catalog.product.deleted (#15156)', () => {
  const originalCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  const existingHandler = commandRegistry.get('catalog.products.delete')

  beforeAll(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
  })

  afterAll(() => {
    if (originalCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = originalCacheFlag
    commandRegistry.unregister('catalog.products.delete')
    if (existingHandler) {
      commandRegistry.register(existingHandler)
    }
  })

  it('evicts the All organizations product list cache before emitting catalog.product.deleted for parent and child orgs', async () => {
    const tenantId = 'tenant-15156'
    const parentOrgId = 'org-parent-15156'
    const childOrgId = 'org-child-15156'
    const parentProductId = 'prod-parent-15156'
    const childProductId = 'prod-child-15156'

    const orgByProductId = new Map<string, string>([
      [parentProductId, parentOrgId],
      [childProductId, childOrgId],
    ])
    const liveProducts = new Set<string>([parentProductId, childProductId])

    // Tenant-scoped in-memory tag cache mirroring the real CacheStrategy contract.
    const cacheEntries = new Map<string, { tenant: string | null; value: unknown; tags: string[] }>()
    const listCacheKey = 'crud|catalog.product|GET|/api/catalog/products|all-orgs'
    const primeAllOrgsCache = () => {
      const items = Array.from(liveProducts).map((id) => ({ id, organization_id: orgByProductId.get(id) }))
      const tags = [
        ...buildCollectionTags('catalog.product', tenantId, [null]),
        ...Array.from(liveProducts).map((id) => buildRecordTag('catalog.product', tenantId, id)),
      ]
      cacheEntries.set(listCacheKey, { tenant: tenantId, value: { items }, tags })
    }

    const cache = {
      get: jest.fn(async (key: string) => {
        const entry = cacheEntries.get(key)
        if (!entry || entry.tenant !== getCurrentCacheTenant()) return null
        return entry.value
      }),
      set: jest.fn(async (key: string, value: unknown, opts?: { tags?: string[] }) => {
        cacheEntries.set(key, { tenant: getCurrentCacheTenant(), value, tags: opts?.tags ?? [] })
      }),
      deleteByTags: jest.fn(async (tags: string[]) => {
        const activeTenant = getCurrentCacheTenant()
        let removed = 0
        for (const [key, entry] of Array.from(cacheEntries.entries())) {
          if (entry.tenant === activeTenant && entry.tags.some((tag) => tags.includes(tag))) {
            cacheEntries.delete(key)
            removed += 1
          }
        }
        return removed
      }),
    }

    const observedCacheAtBroadcast: Array<{
      productId: string
      organizationId: string
      cacheStatus: 'hit' | 'miss'
      remainingIds: string[]
    }> = []

    const pendingEffects: Array<{ productId: string; organizationId: string }> = []
    const dataEngine = {
      markOrmEntityChange: (opts: { identifiers: { id: string; organizationId: string } }) => {
        pendingEffects.push({
          productId: opts.identifiers.id,
          organizationId: opts.identifiers.organizationId,
        })
      },
      flushOrmEntityChanges: async () => {
        const queued = pendingEffects.splice(0, pendingEffects.length)
        for (const effect of queued) {
          // Simulate ProductsDataTable immediately reloading GET /api/catalog/products
          // upon receiving the clientBroadcast `catalog.product.deleted` SSE event.
          const cached = await runWithCacheTenant(tenantId, () => cache.get(listCacheKey)) as {
            items?: Array<{ id: string }>
          } | null
          if (cached) {
            observedCacheAtBroadcast.push({
              productId: effect.productId,
              organizationId: effect.organizationId,
              cacheStatus: 'hit',
              remainingIds: (cached.items ?? []).map((item) => item.id),
            })
          } else {
            // Cache miss: reload fresh rows from the DB and repopulate the cache,
            // mirroring the real GET /api/catalog/products miss path.
            primeAllOrgsCache()
            observedCacheAtBroadcast.push({
              productId: effect.productId,
              organizationId: effect.organizationId,
              cacheStatus: 'miss',
              remainingIds: Array.from(liveProducts),
            })
          }
        }
      },
      drainPendingOrmEntityChanges: () => pendingEffects.splice(0, pendingEffects.length),
    }

    const deleteHandler: CommandHandler<
      { body?: { id?: string } },
      { productId: string }
    > = {
      id: 'catalog.products.delete',
      async prepare(input) {
        const id = input.body?.id ?? ''
        const organizationId = orgByProductId.get(id)
        if (!organizationId) return {}
        return { before: { id, tenantId, organizationId } }
      },
      async execute(input) {
        const id = input.body?.id ?? ''
        const organizationId = orgByProductId.get(id)!
        liveProducts.delete(id)
        dataEngine.markOrmEntityChange({ identifiers: { id, organizationId } })
        return { productId: id }
      },
      async buildLog({ snapshots }) {
        const before = snapshots.before as { id: string; tenantId: string; organizationId: string } | undefined
        if (!before) return null
        return {
          actionLabel: 'Delete catalog product',
          resourceKind: 'catalog.product',
          resourceId: before.id,
          tenantId: before.tenantId,
          organizationId: before.organizationId,
          context: { cacheAliases: ['catalog.product', 'catalog.price'] },
        }
      },
    }
    commandRegistry.unregister('catalog.products.delete')
    commandRegistry.register(deleteHandler)

    const progressService = {
      startJob: jest.fn().mockResolvedValue({ status: 'running', processedCount: 0 }),
      isCancellationRequested: jest.fn().mockResolvedValue(false),
      markCancelled: jest.fn().mockResolvedValue(undefined),
      updateProgress: jest.fn().mockResolvedValue({ status: 'running' }),
      completeJob: jest.fn().mockResolvedValue(undefined),
      failJob: jest.fn().mockResolvedValue(undefined),
    }

    const commandBus = new CommandBus()
    const services: Record<string, unknown> = {
      commandBus,
      progressService,
      cache,
      dataEngine,
      actionLogService: {
        log: jest.fn(async (payload: Record<string, unknown>) => ({
          id: `log-${payload.resourceId}`,
          organizationId: payload.organizationId,
          tenantId: payload.tenantId,
        })),
      },
    }
    const container = {
      hasRegistration: jest.fn((name: string) => Object.prototype.hasOwnProperty.call(services, name)),
      resolve: jest.fn((name: string, opts?: { allowUnregistered?: boolean }) => {
        if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unexpected token: ${name}`)
      }),
    } as unknown as AwilixContainer

    // Prime the All organizations cache with both products before bulk deletion starts.
    primeAllOrgsCache()
    expect(await runWithCacheTenant(tenantId, () => cache.get(listCacheKey))).toEqual({
      items: [
        { id: parentProductId, organization_id: parentOrgId },
        { id: childProductId, organization_id: childOrgId },
      ],
    })

    const summary = await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-15156',
      ids: [parentProductId, childProductId],
      scope: {
        organizationId: null,
        organizationIds: null,
        tenantId,
        userId: 'superadmin-1',
      },
    })

    expect(summary).toEqual({ affectedCount: 2 })
    // Every `catalog.product.deleted` broadcast MUST observe a cache miss (fresh DB state),
    // never a stale cache hit containing the deleted product(s).
    expect(observedCacheAtBroadcast).toEqual([
      {
        productId: parentProductId,
        organizationId: parentOrgId,
        cacheStatus: 'miss',
        remainingIds: [childProductId],
      },
      {
        productId: childProductId,
        organizationId: childOrgId,
        cacheStatus: 'miss',
        remainingIds: [],
      },
    ])
  })
})
