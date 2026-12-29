import * as organizationScope from '@open-mercato/core/modules/directory/utils/organizationScope'
/**
 * Step 3.8 — `search.*` tool pack unit tests.
 *
 * Covers `search.hybrid_search` happy path and `search.get_record_context`
 * happy / miss / tenant isolation, plus per-entity ACL enforcement for
 * issue #5211 (legacy pack must not leak records the caller cannot view).
 */
import searchAiTools from '../search-pack'

const HOME_ORG_ID = '10000000-0000-4000-8000-000000000001'
const ALLOWED_ORG_ID = '10000000-0000-4000-8000-000000000002'
const OTHER_ALLOWED_ORG_ID = '10000000-0000-4000-8000-000000000003'
const TENANT_A_ORG_ID = '10000000-0000-4000-8000-000000000004'

type SearchCall = {
  query: string
  options: Record<string, unknown>
}

type ToolContext = {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: { resolve: (name: string) => unknown }
  userFeatures: string[]
  isSuperAdmin: boolean
}

function findTool(name: string) {
  const tool = searchAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  const container = {
    resolve: jest.fn(),
  }
  return {
    tenantId: 'tenant-1',
    organizationId: HOME_ORG_ID,
    userId: 'user-1',
    container,
    userFeatures: ['search.view'],
    isSuperAdmin: false,
    ...overrides,
  }
}

/**
 * Builds a `container.resolve` DI mock that resolves `em`/`rbacService` so
 * `resolveActorOrganizationScope` (issue #7808) runs the real
 * `resolveOrganizationScopeForRequest` path instead of its no-DI fallback —
 * needed for tests that assert the actual allowed-organization allowlist is
 * enforced. `aclOrganizations: null` means unrestricted (same as the
 * pre-#7808 single-current-org behavior); an array is the restricted
 * allowlist; `[]` means explicitly denied.
 */
function makeOrgScopeResolver(options: {
  aclOrganizations: string[] | null
  isSuperAdmin?: boolean
  knownOrgIds?: string[]
}) {
  const em = {
    find: jest.fn(async (_entity: unknown, filter: { id?: { $in: string[] } }) => {
      const ids = filter?.id?.$in ?? []
      const known = new Set(options.knownOrgIds ?? [HOME_ORG_ID, ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID])
      return ids.filter((id) => known.has(id)).map((id) => ({ id, descendantIds: [] }))
    }),
  }
  const acl = {
    isSuperAdmin: options.isSuperAdmin ?? false,
    features: ['search.view'],
    organizations: options.aclOrganizations,
  }
  const rbacService = {
    loadAcl: jest.fn(async () => acl),
    loadOrganizationAcls: jest.fn(async (_user, _tenant, ids: string[] | null) =>
      new Map((ids ?? [null]).map((id) => [id, acl])),
    ),
  }
  return { em, rbacService }
}

function makeSearchService(results: unknown[]): {
  service: { search: (query: string, options: Record<string, unknown>) => Promise<unknown[]> }
  calls: SearchCall[]
} {
  const calls: SearchCall[] = []
  return {
    calls,
    service: {
      search: async (query: string, options: Record<string, unknown>) => {
        calls.push({ query, options })
        const organizationIds = options.organizationIds as string[] | undefined
        return results.map((result) => ({ organizationId: organizationIds?.[0] ?? null, ...(result as object) }))
      },
    },
  }
}

function makeLookup(configs: Array<{ entityId: string; aclFeatures?: string[]; enabled?: boolean }>) {
  const map = new Map(configs.map((c) => [c.entityId, c]))
  return {
    getEntityConfig: (entityId: string) => map.get(entityId) as any,
    getAllEntityConfigs: () => configs as any,
  }
}

function permissiveLookup(entityIds: string[] = ['catalog:product']) {
  const configs = entityIds.map((id) => ({ entityId: id, aclFeatures: ['search.view'], enabled: true }))
  return makeLookup(configs)
}

describe('search.hybrid_search', () => {
  const tool = findTool('search.hybrid_search')

  it('passes tenant + organization scope and limits through to SearchService', async () => {
    const { service, calls } = makeSearchService([
      {
        entityId: 'catalog:product',
        recordId: 'rec-1',
        score: 0.9,
        source: 'fulltext',
        presenter: { title: 'Product A' },
      },
    ])
    const ctx = makeCtx()
    const lookup = permissiveLookup(['catalog:product'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected resolve ${name}`)
    })
    const result = (await tool.handler(
      { q: 'widget', limit: 10, strategies: ['fulltext', 'vector'], entityTypes: ['catalog:product'] },
      ctx as any,
    )) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0].query).toBe('widget')
    expect(calls[0].options).toMatchObject({
      tenantId: 'tenant-1',
      organizationIds: [HOME_ORG_ID],
      limit: 10,
      strategies: ['fulltext', 'vector'],
      entityTypes: ['catalog:product'],
    })
    expect(result.totalResults).toBe(1)
    expect(result.strategiesUsed).toEqual(['fulltext'])
  })

  it('defaults limit to 20 when omitted', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx()
    const lookup = permissiveLookup(['catalog:product'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      return undefined
    })
    await tool.handler({ q: 'hello' }, ctx as any)
    expect(calls[0].options.limit).toBe(20)
  })

  it('throws when tenant context is missing', async () => {
    const ctx = makeCtx({ tenantId: null })
    ;(ctx.container.resolve as jest.Mock).mockReturnValue({ search: jest.fn() })
    await expect(tool.handler({ q: 'x' }, ctx as any)).rejects.toThrow(/Tenant context/)
  })

  it('withholds results for entity types the caller cannot view', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
      { entityId: 'catalog:catalog_product', aclFeatures: ['catalog.products.view'], enabled: true },
    ])
    const { service, calls } = makeSearchService([
      { entityId: 'customers:customer_person_profile', recordId: 'p1', score: 0.9, source: 'fulltext', presenter: { title: 'Person' } },
      { entityId: 'catalog:catalog_product', recordId: 'c1', score: 0.8, source: 'fulltext', presenter: { title: 'Product' } },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view', 'customers.people.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected resolve ${name}`)
    })
    const result = (await tool.handler({ q: 'test' }, ctx as any)) as Record<string, unknown>
    // Should have narrowed entityTypes to only readable type
    expect((calls[0].options as any).entityTypes).toEqual(['customers:customer_person_profile'])
    // Defense in depth: results filtered to only readable
    expect(result.totalResults).toBe(1)
    expect((result.results as any[])[0].entityId).toBe('customers:customer_person_profile')
  })

  it('short-circuits without calling search when no entity type is readable for an explicit request', async () => {
    const lookup = makeLookup([
      { entityId: 'catalog:catalog_product', aclFeatures: ['catalog.products.view'], enabled: true },
    ])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:catalog_product', recordId: 'c1', score: 0.8, source: 'fulltext' },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler({ q: 'test', entityTypes: ['catalog:catalog_product'] }, ctx as any)) as Record<string, unknown>
    expect(calls).toHaveLength(0)
    expect(result.totalResults).toBe(0)
    expect(result.results).toEqual([])
  })

  it('intersects an explicitly requested mixed set with the readable set', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
      { entityId: 'catalog:catalog_product', aclFeatures: ['catalog.products.view'], enabled: true },
      { entityId: 'secret:thing', aclFeatures: ['secret.view'], enabled: true },
    ])
    const { service, calls } = makeSearchService([
      { entityId: 'customers:customer_person_profile', recordId: 'p1', score: 0.9, source: 'fulltext' },
      { entityId: 'catalog:catalog_product', recordId: 'c1', score: 0.8, source: 'fulltext' },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view', 'customers.people.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    await tool.handler({ q: 'test', entityTypes: ['customers:customer_person_profile', 'catalog:catalog_product', 'secret:thing'] }, ctx as any)
    expect((calls[0].options as any).entityTypes).toEqual(['customers:customer_person_profile'])
  })

  it('drops results a strategy returned for an unreadable entity type (defense in depth)', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
      { entityId: 'secret:thing', aclFeatures: ['secret.view'], enabled: true },
    ])
    const { service } = makeSearchService([
      { entityId: 'customers:customer_person_profile', recordId: 'p1', score: 0.9, source: 'fulltext' },
      { entityId: 'secret:thing', recordId: 's1', score: 0.8, source: 'fulltext' },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view', 'customers.people.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler({ q: 'test' }, ctx as any)) as Record<string, unknown>
    expect((result.results as any[]).every((r: any) => r.entityId === 'customers:customer_person_profile')).toBe(true)
  })

  it('allows a superadmin to see all requested entity types', async () => {
    const lookup = makeLookup([
      { entityId: 'secret:thing', aclFeatures: ['secret.view'], enabled: true },
    ])
    const { service, calls } = makeSearchService([
      { entityId: 'secret:thing', recordId: 's1', score: 0.8, source: 'fulltext' },
    ])
    const ctx = makeCtx({ userFeatures: [], isSuperAdmin: true })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler({ q: 'test', entityTypes: ['secret:thing'] }, ctx as any)) as Record<string, unknown>
    expect(calls[0].options.entityTypes).toEqual(['secret:thing'])
    expect(result.totalResults).toBe(1)
    expect(calls[0].options.organizationIds).toEqual([HOME_ORG_ID])
  })
})

describe('search.get_record_context', () => {
  const tool = findTool('search.get_record_context')

  it('returns the matching hit with presenter/url/links', async () => {
    const match = {
      entityId: 'catalog:product',
      recordId: 'rec-42',
      score: 1,
      source: 'fulltext',
      presenter: { title: 'Widget' },
      url: '/backend/catalog/catalog/products/rec-42',
      links: [{ href: '/backend/catalog/catalog/products/rec-42', label: 'Open', kind: 'primary' }],
    }
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'rec-99', score: 0.5, source: 'fulltext' },
      match,
    ])
    const ctx = makeCtx()
    const lookup = permissiveLookup(['catalog:product'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler(
      { entityId: 'catalog:product', recordId: 'rec-42' },
      ctx as any,
    )) as Record<string, unknown>
    expect(calls[0].query).toBe('rec-42')
    expect(calls[0].options).toMatchObject({
      tenantId: 'tenant-1',
      organizationIds: [HOME_ORG_ID],
      limit: 5,
      entityTypes: ['catalog:product'],
    })
    expect(result.found).toBe(true)
    expect(result.recordId).toBe('rec-42')
    expect(result.presenter).toEqual(match.presenter)
    expect(result.url).toBe(match.url)
    expect(result.links).toEqual(match.links)
  })

  it('returns { found: false } when no hit matches the recordId', async () => {
    const { service } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'other', score: 0.2, source: 'fulltext' },
    ])
    const ctx = makeCtx()
    const lookup = permissiveLookup(['catalog:product'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler(
      { entityId: 'catalog:product', recordId: 'missing' },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.found).toBe(false)
    expect(result.recordId).toBe('missing')
  })

  it('passes the caller tenant/org and never leaks another tenant', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx({ tenantId: 'tenant-A', organizationId: TENANT_A_ORG_ID })
    const lookup = permissiveLookup(['x:y'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    await tool.handler({ entityId: 'x:y', recordId: 'z' }, ctx as any)
    expect(calls[0].options).toMatchObject({
      tenantId: 'tenant-A',
      organizationIds: [TENANT_A_ORG_ID],
    })
    expect(calls[0].options).not.toHaveProperty('bypassTenantScope')
  })

  it('throws when tenant context is missing', async () => {
    const ctx = makeCtx({ tenantId: null })
    ;(ctx.container.resolve as jest.Mock).mockReturnValue({ search: jest.fn() })
    await expect(
      tool.handler({ entityId: 'x:y', recordId: 'z' }, ctx as any),
    ).rejects.toThrow(/Tenant context/)
  })

  it('rejects an explicitly requested unauthorized entity type', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
    ])
    const { service } = makeSearchService([])
    const ctx = makeCtx({ userFeatures: ['search.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    await expect(
      tool.handler({ entityId: 'customers:customer_person_profile', recordId: 'rec-1' }, ctx as any),
    ).rejects.toThrow(/Insufficient permissions/)
  })

  it('allows an authorized caller to retrieve record context', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
    ])
    const { service } = makeSearchService([
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', score: 1, source: 'fulltext', presenter: { title: 'Person' }, url: '/backend/customers/people/rec-1', links: [] },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view', 'customers.people.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler({ entityId: 'customers:customer_person_profile', recordId: 'rec-1' }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(true)
    expect((result as any).presenter.title).toBe('Person')
  })

  it('filters stray results a strategy returned for an unreadable entity (defense in depth)', async () => {
    const lookup = makeLookup([
      { entityId: 'customers:customer_person_profile', aclFeatures: ['customers.people.view'], enabled: true },
      { entityId: 'secret:thing', aclFeatures: ['secret.view'], enabled: true },
    ])
    // User can read person, but strategy returns secret thing for same recordId
    const { service } = makeSearchService([
      { entityId: 'secret:thing', recordId: 'rec-1', score: 1, source: 'fulltext', presenter: { title: 'Secret' } },
    ])
    const ctx = makeCtx({ userFeatures: ['search.view', 'customers.people.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    // Requesting person, but backend returned secret – should be filtered to not found
    const result = (await tool.handler({ entityId: 'customers:customer_person_profile', recordId: 'rec-1' }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(false)
  })

  it('allows a superadmin to retrieve any record context', async () => {
    const lookup = makeLookup([
      { entityId: 'secret:thing', aclFeatures: ['secret.view'], enabled: true },
    ])
    const { service } = makeSearchService([
      { entityId: 'secret:thing', recordId: 'rec-1', score: 1, source: 'fulltext', presenter: { title: 'Secret' }, url: '/x', links: [] },
    ])
    const ctx = makeCtx({ userFeatures: [], isSuperAdmin: true })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    const result = (await tool.handler({ entityId: 'secret:thing', recordId: 'rec-1' }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(true)
  })
})

describe('org-allowlist enforcement (issue #7808)', () => {
  const hybridTool = findTool('search.hybrid_search')
  const recordContextTool = findTool('search.get_record_context')

  it('hybrid_search scopes a restricted user with no current org to their organization allowlist', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'c1', score: 0.8, source: 'fulltext' },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID] })
    const ctx = makeCtx({ organizationId: null })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await hybridTool.handler({ q: 'widget' }, ctx as any)) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0].options.organizationIds).toEqual([ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID])
    expect(result.totalResults).toBe(1)
  })

  it('hybrid_search denies a restricted user whose allowlist is explicitly empty, without calling search', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'c1', score: 0.8, source: 'fulltext' },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [] })
    const ctx = makeCtx({ organizationId: null })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await hybridTool.handler({ q: 'widget' }, ctx as any)) as Record<string, unknown>
    expect(calls).toHaveLength(0)
    expect(result.totalResults).toBe(0)
    expect(result.results).toEqual([])
  })

  it('hybrid_search leaves a superadmin unfiltered regardless of the ACL allowlist', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'c1', score: 0.8, source: 'fulltext' },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [], isSuperAdmin: true })
    const ctx = makeCtx({ organizationId: null, isSuperAdmin: true, userFeatures: [] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await hybridTool.handler({ q: 'widget' }, ctx as any)) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0].options.organizationIds).toBeUndefined()
    expect(result.totalResults).toBe(1)
  })

  it('get_record_context scopes a restricted user with no current org to their organization allowlist', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'rec-42', score: 1, source: 'fulltext', presenter: { title: 'Widget' } },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID] })
    const ctx = makeCtx({ organizationId: null })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await recordContextTool.handler(
      { entityId: 'catalog:product', recordId: 'rec-42' },
      ctx as any,
    )) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0].options.organizationIds).toEqual([ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID])
    expect(result.found).toBe(true)
  })

  it('get_record_context denies a restricted user whose allowlist is explicitly empty, without calling search', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'rec-42', score: 1, source: 'fulltext' },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [] })
    const ctx = makeCtx({ organizationId: null })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await recordContextTool.handler(
      { entityId: 'catalog:product', recordId: 'rec-42' },
      ctx as any,
    )) as Record<string, unknown>
    expect(calls).toHaveLength(0)
    expect(result.found).toBe(false)
  })

  it('get_record_context leaves a superadmin unfiltered regardless of the ACL allowlist', async () => {
    const lookup = permissiveLookup(['catalog:product'])
    const { service, calls } = makeSearchService([
      { entityId: 'catalog:product', recordId: 'rec-42', score: 1, source: 'fulltext', presenter: { title: 'Widget' } },
    ])
    const { em, rbacService } = makeOrgScopeResolver({ aclOrganizations: [], isSuperAdmin: true })
    const ctx = makeCtx({ organizationId: null, isSuperAdmin: true, userFeatures: [] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected ${name}`)
    })
    const result = (await recordContextTool.handler(
      { entityId: 'catalog:product', recordId: 'rec-42' },
      ctx as any,
    )) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0].options.organizationIds).toBeUndefined()
    expect(result.found).toBe(true)
  })
})

describe('search-pack tool surface', () => {
  it('exports exactly the expected tool names and shapes', () => {
    const names = searchAiTools.map((tool) => tool.name)
    expect(names).toEqual(['search.hybrid_search', 'search.get_record_context'])
    for (const tool of searchAiTools) {
      expect(typeof tool.description).toBe('string')
      expect(tool.isMutation).not.toBe(true)
      expect(tool.requiredFeatures).toContain('search.view')
    }
  })
})

describe('search.* record citations', () => {
  function makeUiPartsCtx(results: unknown[]) {
    const { service } = makeSearchService(results)
    const enqueue = jest.fn()
    const ctx = { ...makeCtx(), uiParts: { enqueue } }
    const lookup = permissiveLookup(['catalog:product'])
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      throw new Error(`unexpected ${name}`)
    })
    return { ctx, enqueue }
  }

  it('hybrid_search emits record citations for returned hits and drops unsafe hrefs', async () => {
    const { ctx, enqueue } = makeUiPartsCtx([
      { entityId: 'catalog:product', recordId: 'rec-1', score: 1, source: 'fulltext', presenter: { title: 'Widget' }, url: '/backend/catalog/products/rec-1' },
      { entityId: 'catalog:product', recordId: 'rec-2', score: 0.5, source: 'fulltext', url: 'javascript:alert(1)' },
    ])
    await findTool('search.hybrid_search').handler({ q: 'widget' }, ctx as any)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({
      componentId: 'ai_assistant:citations',
      payload: {
        citations: [
          { kind: 'record', ref: 'catalog:product:rec-1', label: 'Widget', href: '/backend/catalog/products/rec-1' },
          { kind: 'record', ref: 'catalog:product:rec-2' },
        ],
      },
    })
  })

  it('hybrid_search emits nothing when there are no hits', async () => {
    const { ctx, enqueue } = makeUiPartsCtx([])
    await findTool('search.hybrid_search').handler({ q: 'nothing' }, ctx as any)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('get_record_context cites only the matched record', async () => {
    const { ctx, enqueue } = makeUiPartsCtx([
      { entityId: 'catalog:product', recordId: 'rec-9', score: 0.4, source: 'fulltext' },
      { entityId: 'catalog:product', recordId: 'rec-42', score: 1, source: 'fulltext', presenter: { title: 'Gadget' } },
    ])
    await findTool('search.get_record_context').handler({ entityId: 'catalog:product', recordId: 'rec-42' }, ctx as any)
    expect(enqueue).toHaveBeenCalledWith({
      componentId: 'ai_assistant:citations',
      payload: { citations: [{ kind: 'record', ref: 'catalog:product:rec-42', label: 'Gadget' }] },
    })
  })
})

describe('search viewer for per-record visibility (PR #9648 B-8)', () => {
  function resolverFor(ctx: ToolContext, service: unknown, lookup: unknown) {
    return (name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return lookup
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      return undefined
    }
  }

  it('search.hybrid_search passes the calling user as the viewer', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx()
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    expect(calls[0].options.viewer).toEqual({
      auth: {
        sub: 'user-1',
        userId: 'user-1',
        tenantId: 'tenant-1',
        orgId: HOME_ORG_ID,
        features: ['search.view'],
        isSuperAdmin: false,
      },
      container: ctx.container,
    })
  })

  it('search.hybrid_search passes the viewer on the superadmin branch too', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx({ userFeatures: [], isSuperAdmin: true })
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    expect((calls[0].options.viewer as { auth: Record<string, unknown> }).auth).toMatchObject({
      sub: 'user-1',
      isSuperAdmin: true,
    })
  })

  it('runs an API-key caller as the key itself, with no user identity', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = { ...makeCtx(), apiKeyId: 'key-1' }
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    const auth = (calls[0].options.viewer as { auth: Record<string, unknown> }).auth
    expect(auth).toMatchObject({ sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1' })
    expect(auth).not.toHaveProperty('userId')
  })

  it('runs a session-key caller as the key together with its verified user', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = { ...makeCtx(), principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1' }
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    const auth = (calls[0].options.viewer as { auth: Record<string, unknown> }).auth
    expect(auth).toMatchObject({
      sub: 'api_key:session-key-1',
      isApiKey: true,
      keyId: 'session-key-1',
      userId: 'session-user-1',
    })
  })

  it('runs a principal key without a verified user as the key alone', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = { ...makeCtx(), principalApiKeyId: 'key-2' }
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    const auth = (calls[0].options.viewer as { auth: Record<string, unknown> }).auth
    expect(auth).toMatchObject({ sub: 'api_key:key-2', isApiKey: true, keyId: 'key-2' })
    expect(auth).not.toHaveProperty('userId')
  })

  it('runs a caller whose subject is an API key as that key', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = { ...makeCtx(), userId: 'api_key:key-3' }
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup()))
    await findTool('search.hybrid_search').handler({ q: 'clause' }, ctx as any)
    const auth = (calls[0].options.viewer as { auth: Record<string, unknown> }).auth
    expect(auth).toMatchObject({ sub: 'api_key:key-3', isApiKey: true, keyId: 'key-3' })
    expect(auth).not.toHaveProperty('userId')
  })

  it('search.get_record_context passes the viewer', async () => {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx()
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, permissiveLookup(['catalog:product'])))
    await findTool('search.get_record_context').handler({ entityId: 'catalog:product', recordId: 'rec-1' }, ctx as any)
    expect((calls[0].options.viewer as { auth: Record<string, unknown> }).auth).toMatchObject({ sub: 'user-1', tenantId: 'tenant-1' })
  })

  it('search.get_record_context rejects aclFeaturesMode "any" without filterResults and allows it with filterResults', async () => {
    const { service } = makeSearchService([])
    const unsafeLookup = {
      getEntityConfig: () => ({
        entityId: 'sales:sales_note',
        aclFeatures: ['sales.orders.view', 'sales.quotes.view'],
        aclFeaturesMode: 'any' as const,
      }),
      getAllEntityConfigs: () => [],
    }
    const ctx = makeCtx({ userFeatures: ['search.view', 'sales.quotes.view'] })
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, unsafeLookup as any))
    await expect(
      findTool('search.get_record_context').handler({ entityId: 'sales:sales_note', recordId: 'rec-1' }, ctx as any),
    ).rejects.toThrow(/aclFeaturesMode "any" without filterResults/)

    const safeLookup = {
      getEntityConfig: () => ({
        entityId: 'sales:sales_note',
        aclFeatures: ['sales.orders.view', 'sales.quotes.view'],
        aclFeaturesMode: 'any' as const,
        filterResults: ({ results }: { results: unknown[] }) => results,
      }),
      getAllEntityConfigs: () => [],
    }
    ;(ctx.container.resolve as jest.Mock).mockImplementation(resolverFor(ctx, service, safeLookup as any))
    const result = await findTool('search.get_record_context').handler(
      { entityId: 'sales:sales_note', recordId: 'rec-1' },
      ctx as any,
    )
    expect(result).toEqual({ found: false, entityId: 'sales:sales_note', recordId: 'rec-1' })
  })
})


it.each([HOME_ORG_ID, null])('legacy search tools retain actor org %s when requested scope differs', async (actorOrg) => {
  const scopeSpy = jest.spyOn(organizationScope, 'resolveOrganizationScopeForRequest').mockResolvedValue({
    tenantId: 'tenant-1', selectedId: ALLOWED_ORG_ID, filterIds: [ALLOWED_ORG_ID], allowedIds: [ALLOWED_ORG_ID],
  } as never)
  try {
    const { service, calls } = makeSearchService([])
    const ctx = makeCtx({ organizationId: actorOrg })
    ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => {
      if (name === 'searchService') return service
      if (name === 'searchIndexer') return permissiveLookup()
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: ctx.isSuperAdmin, features: ctx.userFeatures, organizations: null }) }
      return undefined
    })
    await findTool('search.hybrid_search').handler({ q: 'example' }, ctx as never)
    await findTool('search.get_record_context').handler({ entityId: 'catalog:product', recordId: 'record-1' }, ctx as never)
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.options).toMatchObject({ organizationIds: [ALLOWED_ORG_ID], viewer: { auth: { orgId: actorOrg } } })
    }
  } finally {
    scopeSpy.mockRestore()
  }
})

it('uses the parent read scope for hybrid search and record context', async () => {
  const scope = {
    tenantId: 'tenant-1',
    selectedId: HOME_ORG_ID,
    filterIds: [HOME_ORG_ID, ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID],
    allowedIds: [HOME_ORG_ID, ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID],
  }
  const scopeSpy = jest.spyOn(organizationScope, 'resolveOrganizationScopeForRequest').mockResolvedValue(scope)
  const lookup = permissiveLookup()
  const { service, calls } = makeSearchService([
    { entityId: 'catalog:product', recordId: 'readable', organizationId: ALLOWED_ORG_ID, score: 1, source: 'tokens' },
    { entityId: 'catalog:product', recordId: 'restricted', organizationId: OTHER_ALLOWED_ORG_ID, score: 1, source: 'tokens' },
    { entityId: 'catalog:product', recordId: 'unrelated', organizationId: TENANT_A_ORG_ID, score: 1, source: 'tokens' },
  ])
  const ctx = makeCtx()
  const scopedAcls = new Map(scope.filterIds.map((id) => [id, {
    features: id === OTHER_ALLOWED_ORG_ID ? [] : ['search.view'],
    organizations: [id],
    isSuperAdmin: false,
  }]))
  const registrations: Record<string, unknown> = {
    searchService: service,
    searchIndexer: lookup,
    rbacService: { loadOrganizationAcls: async () => scopedAcls },
  }
  ;(ctx.container.resolve as jest.Mock).mockImplementation((name: string) => registrations[name])
  try {
    await expect(findTool('search.hybrid_search').handler({ q: 'sample' }, ctx as any)).resolves.toMatchObject({
      totalResults: 1, results: [{ recordId: 'readable' }],
    })
    for (const [recordId, found] of [['readable', true], ['restricted', false], ['unrelated', false]] as const) {
      await expect(findTool('search.get_record_context').handler({ entityId: 'catalog:product', recordId }, ctx as any))
        .resolves.toMatchObject({ found, recordId })
    }
    expect(calls.map(({ options }) => options.organizationIds)).toEqual(
      Array.from({ length: 4 }, () => [HOME_ORG_ID, ALLOWED_ORG_ID]),
    )
  } finally {
    scopeSpy.mockRestore()
  }
})
