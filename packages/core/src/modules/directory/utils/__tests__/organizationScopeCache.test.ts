/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import {
  resolveOrganizationScopeForRequest,
  invalidateOrganizationScopeCacheForTenant,
  invalidateOrganizationScopeCacheForUser,
} from '../organizationScope'

function createMockEm(orgs: Array<{ id: string; descendantIds: string[] }>, apiKey: ApiKey | null = null) {
  const find = jest.fn((_entity: unknown, filter: { id?: { $in: string[] }; tenant?: string }) => {
    const requestedIds = filter?.id?.$in ?? []
    return Promise.resolve(orgs.filter((row) => requestedIds.includes(row.id)))
  })
  const findOne = jest.fn(async (entity: unknown, filter: { id?: string }) => (
    entity === ApiKey && apiKey?.id === filter.id ? apiKey : null
  ))
  return { find, findOne } as unknown as EntityManager
}

function createMockRbac(organizations: string[] | null = ['org-home']) {
  return {
    loadAcl: jest.fn().mockResolvedValue({
      isSuperAdmin: false,
      features: [],
      organizations,
    }),
  } as unknown as RbacService
}

function createMemoryCache() {
  const store = new Map<string, { value: unknown; tags: string[] }>()
  const deleteContexts: Array<string | null> = []
  return {
    store,
    deleteContexts,
    get: jest.fn(async (key: string) => store.get(key)?.value ?? null),
    set: jest.fn(async (key: string, value: unknown, opts?: { tags?: string[] }) => {
      store.set(key, { value, tags: opts?.tags ?? [] })
    }),
    deleteByTags: jest.fn(async (tags: string[]) => {
      deleteContexts.push(getCurrentCacheTenant())
      let removed = 0
      for (const [key, entry] of store.entries()) {
        if (entry.tags.some((tag) => tags.includes(tag))) {
          store.delete(key)
          removed += 1
        }
      }
      return removed
    }),
  }
}

function createContainer(em: EntityManager, rbac: RbacService, cache: unknown | null): AwilixContainer {
  return {
    resolve: (key: string) => {
      if (key === 'em') return em
      if (key === 'rbacService') return rbac
      if (key === 'cache') {
        if (cache === null) throw new Error('cache not registered')
        return cache
      }
      throw new Error(`unexpected DI key: ${key}`)
    },
  } as unknown as AwilixContainer
}

function auth(): AuthContext {
  return {
    sub: '00000000-0000-4000-8000-000000000001',
    tenantId: 'tenant-1',
    orgId: 'org-home',
    isSuperAdmin: false,
  } as AuthContext
}

describe('resolveOrganizationScopeForRequest caching (Phase 4)', () => {
  const originalTtl = process.env.OM_ORG_SCOPE_CACHE_TTL_MS

  afterEach(() => {
    if (originalTtl === undefined) delete process.env.OM_ORG_SCOPE_CACHE_TTL_MS
    else process.env.OM_ORG_SCOPE_CACHE_TTL_MS = originalTtl
  })

  it('caches the scope for the (user, tenant, selectedOrg, requestedTenant) tuple', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    const first = await resolveOrganizationScopeForRequest({ container, auth: auth() })
    const second = await resolveOrganizationScopeForRequest({ container, auth: auth() })

    expect(first).toEqual(second)
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(cache.get).toHaveBeenCalledTimes(2)
    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(1)
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('revalidates session-key organization visibility on the next request', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const key = Object.assign(new ApiKey(), {
      id: 'session-key',
      tenantId: 'tenant-1',
      sessionUserId: 'user-owner',
    })
    const em = createMockEm([
      { id: 'org-home', descendantIds: [] },
      { id: 'org-privileged', descendantIds: [] },
    ], key)
    const rbac = createMockRbac(['org-home', 'org-privileged'])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = { ...auth(), sub: 'api_key:session-key', orgId: null }

    const first = await resolveOrganizationScopeForRequest({ container, auth: actor })
    expect(first.filterIds).toEqual(['org-home', 'org-privileged'])
    ;(rbac.loadAcl as jest.Mock).mockResolvedValue({
      isSuperAdmin: false,
      features: [],
      organizations: ['org-home'],
    })
    const second = await resolveOrganizationScopeForRequest({ container, auth: actor })

    expect(second.filterIds).toEqual(['org-home'])
    expect(second.allowedIds).toEqual(['org-home'])
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(rbac.loadAcl).toHaveBeenCalledTimes(2)
    expect(em.findOne).toHaveBeenCalledWith(ApiKey, { id: 'session-key', deletedAt: null })
  })

  it.each(['session key', 'missing key'])('ignores a pre-existing organization cache for a %s', async (keyState) => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const key = keyState === 'session key'
      ? Object.assign(new ApiKey(), { id: 'session-key', sessionTokenHash: 'session-token' })
      : null
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }], key)
    const rbac = createMockRbac(['org-home'])
    const cache = createMemoryCache()
    const actor = { ...auth(), sub: 'api_key:session-key', orgId: null }
    cache.store.set(`org-scope:v2:${actor.sub}:tenant-1:none:none`, {
      value: {
        selectedId: null,
        filterIds: ['org-home', 'org-privileged'],
        allowedIds: ['org-home', 'org-privileged'],
        tenantId: 'tenant-1',
      },
      tags: [],
    })
    const container = createContainer(em, rbac, cache)

    const result = await resolveOrganizationScopeForRequest({ container, auth: actor })

    expect(result.filterIds).toEqual(['org-home'])
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(rbac.loadAcl).toHaveBeenCalledTimes(1)
  })

  it('retains request-local memoization for session keys with cross-request caching enabled', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const key = Object.assign(new ApiKey(), { id: 'session-key', sessionUserId: 'user-owner' })
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }], key)
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = { ...auth(), sub: 'api_key:session-key' }
    const request = {} as Request

    const first = await resolveOrganizationScopeForRequest({ container, auth: actor, request })
    const second = await resolveOrganizationScopeForRequest({ container, auth: actor, request })

    expect(second).toBe(first)
    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(rbac.loadAcl).toHaveBeenCalledTimes(1)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('retains cross-request organization caching for independent API keys', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const key = Object.assign(new ApiKey(), { id: 'independent-key', createdBy: 'user-owner' })
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }], key)
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = { ...auth(), sub: 'api_key:independent-key' }

    const first = await resolveOrganizationScopeForRequest({ container, auth: actor })
    const second = await resolveOrganizationScopeForRequest({ container, auth: actor })

    expect(second).toEqual(first)
    expect(em.findOne).toHaveBeenCalledTimes(2)
    expect(rbac.loadAcl).toHaveBeenCalledTimes(1)
    expect(cache.get).toHaveBeenCalledTimes(2)
    expect(cache.set).toHaveBeenCalledTimes(1)
  })

  it('revalidates actingUserId-bound API-key organization visibility without cross-request cache (#13909)', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const key = Object.assign(new ApiKey(), {
      id: 'acting-key',
      tenantId: 'tenant-1',
      actingUserId: 'user-acting',
    })
    const em = createMockEm([
      { id: 'org-home', descendantIds: [] },
      { id: 'org-restricted', descendantIds: [] },
    ], key)
    const rbac = createMockRbac(['org-home', 'org-restricted'])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = { ...auth(), sub: 'api_key:acting-key', orgId: null }

    const first = await resolveOrganizationScopeForRequest({ container, auth: actor })
    expect(first.filterIds).toEqual(['org-home', 'org-restricted'])
    ;(rbac.loadAcl as jest.Mock).mockResolvedValue({
      isSuperAdmin: false,
      features: [],
      organizations: ['org-home'],
    })
    const second = await resolveOrganizationScopeForRequest({ container, auth: actor })

    expect(second.filterIds).toEqual(['org-home'])
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(rbac.loadAcl).toHaveBeenCalledTimes(2)
  })

  it('does not classify session API keys when cross-request caching is disabled', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '0'
    const key = Object.assign(new ApiKey(), { id: 'session-key', sessionUserId: 'user-owner' })
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }], key)
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = { ...auth(), sub: 'api_key:session-key' }

    await resolveOrganizationScopeForRequest({ container, auth: actor })
    await resolveOrganizationScopeForRequest({ container, auth: actor })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(rbac.loadAcl).toHaveBeenCalledTimes(2)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('evicts a delegated-key scope when the owner organization ACL changes', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([
      { id: 'org-home', descendantIds: [] },
      { id: 'org-other', descendantIds: [] },
    ])
    const rbac = createMockRbac(['org-home'])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const ownerId = '00000000-0000-4000-8000-000000000001'
    const keyAuth = { ...auth(), sub: 'api_key:key-1', userId: ownerId, isApiKey: true, orgId: null } as AuthContext
    const first = await resolveOrganizationScopeForRequest({ container, auth: keyAuth, selectedId: null })
    expect(first.filterIds).toEqual(['org-home'])
    ;(rbac.loadAcl as jest.Mock).mockResolvedValue({ isSuperAdmin: false, features: [], organizations: ['org-other'] })
    await invalidateOrganizationScopeCacheForUser(container, ownerId, 'tenant-1')
    const second = await resolveOrganizationScopeForRequest({ container, auth: keyAuth, selectedId: null })
    expect(second.filterIds).toEqual(['org-other'])
  })

  it('ignores pre-ceiling API-key scope cache entries without owner invalidation tags', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac([])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const keyAuth = { ...auth(), sub: 'api_key:key-1', userId: auth()!.sub, isApiKey: true, orgId: null } as AuthContext
    cache.store.set('org-scope:v2:api_key:key-1:tenant-1:none:none', {
      value: { selectedId: null, filterIds: ['org-home'], allowedIds: ['org-home'], tenantId: 'tenant-1' },
      tags: [],
    })
    const scope = await resolveOrganizationScopeForRequest({ container, auth: keyAuth, selectedId: null })
    expect(scope.filterIds).toEqual([])
  })

  it('memoizes resolution per request, deduping the double resolution (issue #2259)', async () => {
    // TTL off: the cross-request cache is disabled, so any dedupe must come from
    // the per-request memo keyed on the shared Request instance.
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '0'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const request = {} as unknown as Request

    const first = await resolveOrganizationScopeForRequest({ container, auth: auth(), request })
    const second = await resolveOrganizationScopeForRequest({ container, auth: auth(), request })

    expect(first).toBe(second)
    expect(cache.set).not.toHaveBeenCalled()
    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(1)
    expect((em.find as jest.Mock).mock.calls.length).toBe(1)
  })

  it('does not share the per-request memo across distinct requests (issue #2259)', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '0'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    await resolveOrganizationScopeForRequest({ container, auth: auth(), request: {} as unknown as Request })
    await resolveOrganizationScopeForRequest({ container, auth: auth(), request: {} as unknown as Request })

    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(2)
  })

  it('does not cache when OM_ORG_SCOPE_CACHE_TTL_MS=0', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '0'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    await resolveOrganizationScopeForRequest({ container, auth: auth() })
    await resolveOrganizationScopeForRequest({ container, auth: auth() })
    expect(cache.set).not.toHaveBeenCalled()
    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(2)
  })

  it.each([
    ['uncached', '0', 2],
    ['cached', '60000', 1],
  ])('preserves an explicit empty ACL as deny-all on the %s path', async (_path, ttl, expectedAclCalls) => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = ttl
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac([])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    const first = await resolveOrganizationScopeForRequest({ container, auth: auth() })
    const second = await resolveOrganizationScopeForRequest({ container, auth: auth() })

    expect(first).toEqual({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
    })
    expect(second).toEqual(first)
    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(expectedAclCalls)
  })

  it('ignores earlier cached scope widening and caches the current deny-all scope', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac([])
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)
    const actor = auth()
    const legacyKey = `org-scope:v2:${actor.sub}:tenant-1:none:none`
    const currentKey = `org-scope:v3:${actor.sub}:tenant-1:none:none`
    cache.store.set(legacyKey, {
      value: {
        selectedId: 'org-home',
        filterIds: ['org-home'],
        allowedIds: null,
        tenantId: 'tenant-1',
      },
      tags: [`org-scope:v2:user:${actor.sub}`, 'org-scope:v2:tenant:tenant-1'],
    })

    const first = await resolveOrganizationScopeForRequest({ container, auth: actor })
    const second = await resolveOrganizationScopeForRequest({ container, auth: actor })

    const denyAllScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
    }
    expect(first).toEqual(denyAllScope)
    expect(second).toEqual(denyAllScope)
    expect(cache.get).toHaveBeenNthCalledWith(1, currentKey)
    expect(cache.get).toHaveBeenNthCalledWith(2, currentKey)
    expect(cache.get).not.toHaveBeenCalledWith(legacyKey)
    expect(cache.store.get(currentKey)?.value).toEqual(denyAllScope)
    expect(cache.store.get(legacyKey)?.value).toMatchObject({ filterIds: ['org-home'] })
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect((rbac.loadAcl as jest.Mock).mock.calls.length).toBe(1)
  })

  it('invalidateOrganizationScopeCacheForTenant drops entries tagged for that tenant', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    await resolveOrganizationScopeForRequest({ container, auth: auth() })
    expect(cache.store.size).toBe(1)
    await invalidateOrganizationScopeCacheForTenant(container, 'tenant-1')
    expect(cache.store.size).toBe(0)
    expect(cache.deleteContexts).toEqual(['tenant-1'])
  })

  it('invalidateOrganizationScopeCacheForUser drops only that user', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const cache = createMemoryCache()
    const container = createContainer(em, rbac, cache)

    await resolveOrganizationScopeForRequest({ container, auth: auth() })
    await resolveOrganizationScopeForRequest({
      container,
      auth: { ...auth(), sub: '00000000-0000-4000-8000-000000000002' } as AuthContext,
    })
    expect(cache.store.size).toBe(2)
    await invalidateOrganizationScopeCacheForUser(
      container,
      '00000000-0000-4000-8000-000000000001',
      'tenant-1',
    )
    expect(cache.store.size).toBe(1)
    expect(cache.deleteContexts).toEqual(['tenant-1'])
  })

  it('falls back to uncached resolution when cache is not registered', async () => {
    process.env.OM_ORG_SCOPE_CACHE_TTL_MS = '60000'
    const em = createMockEm([{ id: 'org-home', descendantIds: [] }])
    const rbac = createMockRbac()
    const container = createContainer(em, rbac, null)
    const result = await resolveOrganizationScopeForRequest({ container, auth: auth() })
    expect(result.tenantId).toBe('tenant-1')
  })
})
