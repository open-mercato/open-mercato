// CRUD GET opts into read-replica routing, and a list read that a replica
// served never writes the list cache (a replica may lag behind a save that just
// invalidated it).

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { makeCrudRoute, resolveCrudRouteModuleId } from '@open-mercato/shared/lib/crud/factory'
import { isReadReplicaEligible, markPrimarySticky, noteRoutedRead, registerReadReplicaRouter } from '@open-mercato/shared/lib/db/read-routing'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { ACCESS_SCOPE_QUERY_HOOK_DI_KEY, type AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import { z } from 'zod'

const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const tenantId = '123e4567-e89b-12d3-a456-426614174000'

let rows: Array<{ id: string; name: string }> = []

const observedEligibility: boolean[] = []

const queryEngine = {
  query: jest.fn(async () => {
    const eligible = isReadReplicaEligible()
    observedEligibility.push(eligible)
    if (eligible) noteRoutedRead()
    return { items: rows.map((row) => ({ ...row, tenant_id: tenantId })), total: rows.length }
  }),
}

const store = new Map<string, { value: unknown; tags: string[] }>()
const cache = {
  get: jest.fn(async (key: string) => store.get(key)?.value ?? null),
  set: jest.fn(async (key: string, value: unknown, options?: { tags?: string[] }) => {
    store.set(key, { value, tags: options?.tags ?? [] })
  }),
  delete: jest.fn(async (key: string) => { store.delete(key) }),
  deleteByTags: jest.fn(async (tags: string[]) => {
    let removed = 0
    for (const [key, entry] of Array.from(store.entries())) {
      if (entry.tags.some((tag) => tags.includes(tag))) {
        store.delete(key)
        removed += 1
      }
    }
    return removed
  }),
}

let activeAccessQueryHook: AccessScopeQueryHook | undefined
let onCreateContainer: (() => void) | undefined
let onAccessLog: (() => void) | undefined

const buildContainer = () => {
  onCreateContainer?.()
  return {
    resolve: (name: string) => ({
      em: {},
      queryEngine,
      cache,
      accessLogService: { log: jest.fn(async () => { onAccessLog?.() }) },
      ...(activeAccessQueryHook ? { [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: activeAccessQueryHook } : {}),
    } as Record<string, unknown>)[name],
  }
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => buildContainer(),
}))

const authEligibility: boolean[] = []

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const buildAuth = () => ({
    sub: 'user-a',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    roles: ['admin'],
  })
  return {
    getAuthFromCookies: async () => buildAuth(),
    getAuthFromRequest: async () => {
      const { isReadReplicaEligible: eligibleNow } = jest.requireActual('@open-mercato/shared/lib/db/read-routing') as typeof import('@open-mercato/shared/lib/db/read-routing')
      authEligibility.push(eligibleNow())
      return buildAuth()
    },
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => {}),
}))

class TenantGroup {}

const querySchema = z.object({
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(50),
})

const route = makeCrudRoute({
  metadata: { GET: { requireAuth: true } },
  orm: { entity: TenantGroup, idField: 'id', orgField: null, tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  events: { module: 'example', entity: 'tenant_group' },
  indexer: { entityType: 'example:tenant_group' },
  list: {
    schema: querySchema,
    entityId: 'example:tenant_group',
    fields: ['id', 'name'],
    transformItem: (item: { id: string; name: string }) => ({ id: item.id, name: item.name }),
  },
})

const url = 'http://x/api/example/tenant-groups?page=1&pageSize=10'

describe('CRUD Factory — read-replica routing', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE

  beforeAll(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
  })

  afterAll(() => {
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
  })

  beforeEach(() => {
    jest.clearAllMocks()
    store.clear()
    rows = [{ id: 'group-1', name: 'Wholesale' }]
    observedEligibility.length = 0
    authEligibility.length = 0
    activeAccessQueryHook = undefined
    onCreateContainer = undefined
    onAccessLog = undefined
    registerApiInterceptors([])
  })

  afterEach(() => {
    registerReadReplicaRouter(undefined)
  })

  it('without replicas the list is read on the primary and cached as before', async () => {
    const response = await route.GET(new Request(url))
    expect(response.status).toBe(200)
    expect(observedEligibility).toEqual([false])
    expect(cache.set).toHaveBeenCalledTimes(1)
  })

  it('a GET is replica-eligible as an api source', async () => {
    registerReadReplicaRouter({ allowsSource: (source) => source === 'api', replicaAvailability: () => 'available' })
    const response = await route.GET(new Request(url))
    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([{ id: 'group-1', name: 'Wholesale' }])
    expect(observedEligibility).toEqual([true])
    expect(authEligibility.every((eligible) => eligible === false)).toBe(true)
  })

  it('routes with the module of the CRUD route, so per-module replicas apply', async () => {
    const modules: Array<string | undefined> = []
    registerReadReplicaRouter({
      allowsSource: () => true,
      replicaAvailability: (module) => {
        modules.push(module)
        return 'available'
      },
    })
    await route.GET(new Request(url))
    expect(modules.length).toBeGreaterThan(0)
    expect(new Set(modules)).toEqual(new Set(['example']))
  })

  it('a list served by a replica is not written to the list cache', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const first = await route.GET(new Request(url))
    expect(first.headers.get('x-om-cache')).toBe('miss')
    expect(cache.set).not.toHaveBeenCalled()
    expect(store.size).toBe(0)

    rows = [{ id: 'group-1', name: 'Wholesale (renamed)' }]
    const second = await route.GET(new Request(url))
    expect(second.headers.get('x-om-cache')).toBe('miss')
    expect((await second.json()).items).toEqual([{ id: 'group-1', name: 'Wholesale (renamed)' }])
  })

  it('a list read on the primary while replicas are out of rotation is still cached', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'unavailable' })
    await route.GET(new Request(url))
    expect(observedEligibility).toEqual([false])
    expect(cache.set).toHaveBeenCalledTimes(1)
  })

  it('pins before-interceptors, beforeList hooks, and row-access resolution to the primary while keeping list reads replica-eligible', async () => {
    const interceptorEligibility: boolean[] = []
    const beforeListEligibility: boolean[] = []
    const rowAccessEligibility: boolean[] = []

    registerReadReplicaRouter({ allowsSource: (source) => source === 'api', replicaAvailability: () => 'available' })
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.read-routing-check',
            targetRoute: 'example/tenant-groups',
            methods: ['GET'],
            before: async () => {
              interceptorEligibility.push(isReadReplicaEligible())
              return { ok: true }
            },
          },
        ],
      },
    ])
    activeAccessQueryHook = {
      governs: () => true,
      decide: async () => {
        rowAccessEligibility.push(isReadReplicaEligible())
        return { kind: 'unrestricted' }
      },
    }

    const hookedRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: TenantGroup, idField: 'id', orgField: null, tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      events: { module: 'example', entity: 'tenant_group' },
      indexer: { entityType: 'example:tenant_group' },
      hooks: {
        beforeList: async () => {
          beforeListEligibility.push(isReadReplicaEligible())
        },
      },
      list: {
        schema: querySchema,
        entityId: 'example:tenant_group',
        fields: ['id', 'name'],
        transformItem: (item: { id: string; name: string }) => ({ id: item.id, name: item.name }),
      },
    })

    const response = await hookedRoute.GET(new Request(url))
    expect(response.status).toBe(200)
    expect(interceptorEligibility).toEqual([false])
    expect(beforeListEligibility).toEqual([false])
    expect(rowAccessEligibility).toEqual([false])
    expect(observedEligibility).toEqual([true])
  })

  it('keeps list reads and post-log reads replica-eligible even if container setup or access logging touches a write connection', async () => {
    const afterListEligibility: boolean[] = []
    registerReadReplicaRouter({ allowsSource: (source) => source === 'api', replicaAvailability: () => 'available' })
    onCreateContainer = () => { markPrimarySticky() }
    onAccessLog = () => { markPrimarySticky() }

    const auditedRoute = makeCrudRoute({
      metadata: { GET: { requireAuth: true } },
      orm: { entity: TenantGroup, idField: 'id', orgField: null, tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      events: { module: 'example', entity: 'tenant_group' },
      indexer: { entityType: 'example:tenant_group' },
      hooks: {
        afterList: async () => {
          afterListEligibility.push(isReadReplicaEligible())
        },
      },
      list: {
        schema: querySchema,
        entityId: 'example:tenant_group',
        fields: ['id', 'name'],
        transformItem: (item: { id: string; name: string }) => ({ id: item.id, name: item.name }),
      },
    })

    const response = await auditedRoute.GET(new Request(url))
    expect(response.status).toBe(200)
    expect(observedEligibility).toEqual([true])
    expect(afterListEligibility).toEqual([true])
  })
})

describe('resolveCrudRouteModuleId', () => {
  it('prefers the events module, then the entity id prefix, then the command id prefix', () => {
    expect(resolveCrudRouteModuleId({ events: { module: 'catalog' }, list: { entityId: 'sales:order' } })).toBe('catalog')
    expect(resolveCrudRouteModuleId({ list: { entityId: 'customer_accounts:account' } })).toBe('customer_accounts')
    expect(resolveCrudRouteModuleId({ actions: { update: { commandId: 'sales.orders.update' } } })).toBe('sales')
    expect(resolveCrudRouteModuleId({})).toBeUndefined()
    expect(resolveCrudRouteModuleId({ list: { entityId: 'Not A Module' } })).toBeUndefined()
  })
})
