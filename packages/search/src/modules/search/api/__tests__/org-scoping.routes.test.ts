const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

const mockResolveOrganizationScopeForRequest = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../lib/embedding-config', () => ({
  resolveEmbeddingRuntimeConfig: jest.fn().mockResolvedValue({ config: null, source: 'env' }),
}))

const mockResolveGlobalSearchStrategies = jest.fn().mockResolvedValue(['tokens'])
jest.mock('../../lib/global-search-config', () => ({
  resolveGlobalSearchStrategies: (...args: unknown[]) => mockResolveGlobalSearchStrategies(...args),
}))

const mockRecordIndexerLog = jest.fn().mockResolvedValue(undefined)
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...args),
}))

const mockWriteCoverageCounts = jest.fn().mockResolvedValue(undefined)
jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({
  writeCoverageCounts: (...args: unknown[]) => mockWriteCoverageCounts(...args),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: async () => ({
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: ['feature_toggles:feature_toggle'],
  }),
}))

import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { SearchService } from '../../../../service'
import type { SearchResult, SearchStrategy } from '../../../../types'
import { GET as hybridSearchGet } from '../search/route'
import { GET as globalSearchGet } from '../search/global/route'
import { GET as indexGet, DELETE as indexDelete } from '../index/route'

type MockOrganizationScope = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
}

/**
 * The hybrid search route resolves `rbacService` + `searchIndexer` to drop results
 * whose entity type the caller has no view feature for (issue #5168). These org-scoping
 * cases are about organization filtering, so the caller is a superadmin and the
 * per-entity gate stays out of the way.
 */
function createSearchContainer(searchService: Pick<SearchService, 'search'>) {
  const registrations: Record<string, unknown> = {
    searchService,
    searchIndexer: { getEntityConfig: () => undefined, getAllEntityConfigs: () => [] },
    rbacService: {
      loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null }),
      loadOrganizationAcls: jest.fn(async (_user, _tenant, ids: string[]) =>
        new Map(ids.map((id) => [id, { isSuperAdmin: true, features: ['*'], organizations: null }])),
      ),
    },
  }
  return {
    hasRegistration: (name: string) => name in registrations,
    resolve: jest.fn((name: string) => registrations[name]),
    dispose: jest.fn(),
  }
}

describe('Search API organizationId scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('/api/search/search uses resolved org scope (selected org)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })

    const searchService = {
      search: jest.fn().mockResolvedValue([{ entityId: 'x:y', recordId: '1', organizationId: 'org-A', score: 1, source: 'tokens' }]),
    }
    const container = createSearchContainer(searchService)
    mockCreateRequestContainer.mockResolvedValue(container)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-A',
      filterIds: ['org-A'],
      allowedIds: ['org-A'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/search?q=test')
    const res = await hybridSearchGet(req)

    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(
      expect.objectContaining({ container, auth: expect.anything(), request: req }),
    )
    expect(searchService.search).toHaveBeenCalledTimes(1)

    const passedOptions = (searchService.search as jest.Mock).mock.calls[0][1] as Record<string, unknown>
    expect(passedOptions.organizationId).toBeUndefined()
    expect(passedOptions.organizationIds).toEqual(['org-A'])

    const body = await res.json()
    expect(Array.isArray(body.results)).toBe(true)
  })

  test('/api/search/search/global uses full allowed org scope when no single org is selected', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })

    const searchService = {
      search: jest.fn().mockResolvedValue([]),
    }
    // The global route also resolves rbacService + searchIndexer to filter results
    // by per-entity view features (issue #5163).
    const registrations: Record<string, unknown> = {
      searchService,
      searchIndexer: { getEntityConfig: () => undefined, getAllEntityConfigs: () => [] },
      rbacService: {
        loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null }),
      loadOrganizationAcls: jest.fn(async (_user, _tenant, ids: string[]) =>
        new Map(ids.map((id) => [id, { isSuperAdmin: true, features: ['*'], organizations: null }])),
      ),
      },
    }
    const container = {
      hasRegistration: (name: string) => name in registrations,
      resolve: jest.fn((name: string) => registrations[name]),
      dispose: jest.fn(),
    }
    mockCreateRequestContainer.mockResolvedValue(container)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: ['org-A', 'org-B'],
      allowedIds: ['org-A', 'org-B'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/search/global?q=test')
    await globalSearchGet(req)

    const passedOptions = (searchService.search as jest.Mock).mock.calls[0][1] as Record<string, unknown>
    expect(passedOptions.organizationId).toBeUndefined()
    expect(passedOptions.organizationIds).toEqual(['org-A', 'org-B'])
  })

  test('/api/search/search uses full allowed org scope when restricted user has no selected org', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })

    const searchService = {
      search: jest.fn().mockResolvedValue([]),
    }
    const container = createSearchContainer(searchService)
    mockCreateRequestContainer.mockResolvedValue(container)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: ['org-A', 'org-B'],
      allowedIds: ['org-A', 'org-B'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/search?q=test')
    await hybridSearchGet(req)

    const passedOptions = (searchService.search as jest.Mock).mock.calls[0][1] as Record<string, unknown>
    expect(passedOptions.organizationId).toBeUndefined()
    expect(passedOptions.organizationIds).toEqual(['org-A', 'org-B'])
  })

  test('/api/search/index list respects resolved org scope and does not default to org NULL', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })

    const vectorStrategy = {
      id: 'vector',
      isAvailable: jest.fn().mockResolvedValue(true),
      listEntries: jest.fn().mockResolvedValue([]),
    }
    const searchService = {
      getStrategies: jest.fn().mockReturnValue([vectorStrategy]),
    }

    const registrations: Record<string, unknown> = {
      searchService,
      searchIndexer: { getEntityConfig: () => undefined, getAllEntityConfigs: () => [] },
      rbacService: { loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'] }) },
    }
    const container = {
      hasRegistration: (name: string) => name in registrations,
      resolve: jest.fn((name: string) => registrations[name]),
      dispose: jest.fn(),
    }
    mockCreateRequestContainer.mockResolvedValue(container)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-A',
      filterIds: ['org-A'],
      allowedIds: ['org-A'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/index?limit=10&offset=0')
    await indexGet(req)

    expect(vectorStrategy.listEntries).toHaveBeenCalledTimes(1)
    const passedOptions = (vectorStrategy.listEntries as jest.Mock).mock.calls[0][0] as Record<string, unknown>
    expect(passedOptions.organizationId).toEqual('org-A')
  })
})

describe('Search API DELETE /api/search/index organizationId scoping (issue #2935)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  function setupContainer() {
    const searchIndexer = {
      listEnabledEntities: jest.fn().mockReturnValue(['demo:item', 'demo:other']),
      purgeEntity: jest.fn().mockResolvedValue(undefined),
    }
    const container = {
      resolve: jest.fn((name: string) => (name === 'searchIndexer' ? searchIndexer : undefined)),
      dispose: jest.fn(),
    }
    mockCreateRequestContainer.mockResolvedValue(container)
    return { searchIndexer, container }
  }

  test('scopes the purge to the caller selected organization (never tenant-wide)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })
    const { searchIndexer } = setupContainer()
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-A',
      filterIds: ['org-A'],
      allowedIds: ['org-A'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/index?entityId=demo:item', { method: 'DELETE' })
    const res = await indexDelete(req)

    expect(res.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(
      expect.objectContaining({ container: expect.anything(), auth: expect.anything(), request: req }),
    )
    expect(searchIndexer.purgeEntity).toHaveBeenCalledTimes(1)
    expect(searchIndexer.purgeEntity).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 'demo:item', tenantId: 't1', organizationId: 'org-A' }),
    )
  })

  test('purges the full authorized org set (never tenant-wide) for a restricted user with no selected org', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: null, sub: 'user-1', isSuperAdmin: false })
    const { searchIndexer } = setupContainer()
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: ['org-A', 'org-B'],
      allowedIds: ['org-A', 'org-B'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/index?entityId=demo:item', { method: 'DELETE' })
    const res = await indexDelete(req)

    expect(res.status).toBe(200)
    const purgedOrgs = (searchIndexer.purgeEntity as jest.Mock).mock.calls.map(
      (call) => (call[0] as { organizationId?: string | null }).organizationId,
    )
    expect(purgedOrgs).toEqual(expect.arrayContaining(['org-A', 'org-B']))
    expect(purgedOrgs).not.toContain(undefined)
    expect(purgedOrgs).not.toContain(null)
  })

  test('purges nothing when the caller has no accessible organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })
    const { searchIndexer } = setupContainer()
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/index?entityId=demo:item', { method: 'DELETE' })
    const res = await indexDelete(req)

    expect(res.status).toBe(200)
    expect(searchIndexer.purgeEntity).not.toHaveBeenCalled()
  })

  test('allows a tenant-wide purge for an unrestricted (super-admin) caller', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: null, sub: 'user-1', isSuperAdmin: true })
    const { searchIndexer } = setupContainer()
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 't1',
    } satisfies MockOrganizationScope)

    const req = new Request('http://localhost/api/search/index?entityId=demo:item', { method: 'DELETE' })
    const res = await indexDelete(req)

    expect(res.status).toBe(200)
    expect(searchIndexer.purgeEntity).toHaveBeenCalledTimes(1)
    const arg = (searchIndexer.purgeEntity as jest.Mock).mock.calls[0][0] as { organizationId?: string | null }
    expect(arg.organizationId).toBeUndefined()
  })
})

describe('Search API during a tenant key outage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-A',
      filterIds: ['org-A'],
      allowedIds: ['org-A'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)
  })

  test.each([
    ['/api/search/search', hybridSearchGet, 'http://localhost/api/search/search?q=test'],
    ['/api/search/search/global', globalSearchGet, 'http://localhost/api/search/search/global?q=test'],
  ])('%s answers 503 ENCRYPTION_UNAVAILABLE instead of a generic 500', async (_route, handler, url) => {
    const searchService = { search: jest.fn().mockRejectedValue(new EncryptionUnavailableError()) }
    mockCreateRequestContainer.mockResolvedValue(createSearchContainer(searchService))

    const res = await handler(new Request(url))

    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.code).toBe('ENCRYPTION_UNAVAILABLE')
  })
})

describe('Search API with a real SearchService', () => {
  const routes = [
    ['/api/search/search', hybridSearchGet, 'http://localhost/api/search/search?q=test'],
    ['/api/search/search/global', globalSearchGet, 'http://localhost/api/search/search/global?q=test'],
  ] as const

  function strategy(id: string, search: jest.Mock): SearchStrategy {
    return {
      id,
      name: id,
      priority: 10,
      isAvailable: jest.fn().mockResolvedValue(true),
      ensureReady: jest.fn().mockResolvedValue(undefined),
      search,
      index: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    }
  }

  function hit(overrides: Partial<SearchResult> = {}): SearchResult {
    return { entityId: 'demo:item', recordId: 'rec-1', score: 1, source: 'custom', organizationId: 'org-A', presenter: { title: 'Item' }, url: '/backend/demo/rec-1', ...overrides }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveGlobalSearchStrategies.mockResolvedValue(['tokens', 'fulltext'])
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'org-A', sub: 'user-1', isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-A',
      filterIds: ['org-A'],
      allowedIds: ['org-A'],
      tenantId: 't1',
    } satisfies MockOrganizationScope)
  })

  afterEach(() => {
    mockResolveGlobalSearchStrategies.mockResolvedValue(['tokens'])
  })

  async function call(handler: (req: Request) => Promise<Response>, url: string, service: SearchService) {
    mockCreateRequestContainer.mockResolvedValue(createSearchContainer(service))
    const res = await handler(new Request(url))
    return { status: res.status, body: await res.json() as Record<string, unknown>, headers: res.headers }
  }

  test.each(routes)('%s keeps verified global results in a finite organization scope', async (_route, handler, url) => {
    const catalogueHit = hit({ entityId: 'feature_toggles:feature_toggle', recordId: 'catalogue', organizationId: null })
    const service = new SearchService({
      strategies: [strategy('tokens', jest.fn().mockResolvedValue([
        catalogueHit,
        hit({ recordId: 'unscoped', organizationId: null }),
        hit({ recordId: 'other-organization', organizationId: 'org-B' }),
      ]))],
      defaultStrategies: ['tokens'],
    })

    const { status, body } = await call(handler, url, service)

    expect(status).toBe(200)
    expect(body.results).toEqual([expect.objectContaining({
      entityId: catalogueHit.entityId,
      recordId: catalogueHit.recordId,
      organizationId: null,
    })])
  })

  test.each(routes)('%s answers 503 with no results when only one strategy throws', async (_route, handler, url) => {
    const service = new SearchService({
      strategies: [
        strategy('tokens', jest.fn().mockResolvedValue([hit()])),
        strategy('fulltext', jest.fn().mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))),
      ],
      defaultStrategies: ['tokens', 'fulltext'],
    })

    const { status, body, headers } = await call(handler, url, service)

    expect(status).toBe(503)
    expect(body.code).toBe('ENCRYPTION_UNAVAILABLE')
    expect(body.results).toBeUndefined()
    expect(headers.get('retry-after')).toBe('30')
  })

  test.each(routes)('%s answers 503 when a filterResults hook throws it', async (_route, handler, url) => {
    const service = new SearchService({
      strategies: [strategy('tokens', jest.fn().mockResolvedValue([hit()]))],
      defaultStrategies: ['tokens'],
      resolveResultFilter: () => async () => {
        throw new EncryptionUnavailableError()
      },
    })

    const { status, body } = await call(handler, url, service)

    expect(status).toBe(503)
    expect(body.code).toBe('ENCRYPTION_UNAVAILABLE')
    expect(body.results).toBeUndefined()
  })

  test.each(routes)('%s still degrades on another strategy or hook error', async (_route, handler, url) => {
    const service = new SearchService({
      strategies: [
        strategy('tokens', jest.fn().mockResolvedValue([hit(), hit({ entityId: 'demo:gated', recordId: 'rec-2' })])),
        strategy('fulltext', jest.fn().mockRejectedValue(new Error('meilisearch down'))),
      ],
      defaultStrategies: ['tokens', 'fulltext'],
      resolveResultFilter: (entityId) => (entityId === 'demo:gated'
        ? async () => {
          throw new Error('lookup failed')
        }
        : undefined),
    })

    const { status, body } = await call(handler, url, service)

    expect(status).toBe(200)
    expect((body.results as SearchResult[]).map((result) => result.recordId)).toEqual(['rec-1'])
  })
})

describe.each([
  ['/api/search/search', hybridSearchGet],
  ['/api/search/search/global', globalSearchGet],
] as const)('%s canonical read scope', (path, handler) => {
  const orgIds = ['parent', 'readable-child', 'restricted-child']
  const result = (recordId: string, organizationId: string): SearchResult => ({
    entityId: 'demo:item', recordId, organizationId, score: 1, source: 'tokens',
  })

  beforeEach(() => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 't1', orgId: 'parent', sub: 'user-1' })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'parent', tenantId: 't1', filterIds: orgIds, allowedIds: orgIds,
    })
  })

  test('returns readable descendant hits with per-organization entity grants', async () => {
    const search = jest.fn().mockResolvedValue([
      result('parent-item', 'parent'),
      result('child-item', 'readable-child'),
      result('restricted-item', 'restricted-child'),
      result('unrelated-item', 'other'),
    ])
    const loadOrganizationAcls = jest.fn(async () => new Map(
      [...orgIds, 'other'].map((id) => [id, {
        isSuperAdmin: false,
        features: id === 'restricted-child' ? [] : ['demo.view'],
        organizations: [id],
      }]),
    ))
    const config = { entityId: 'demo:item', aclFeatures: ['demo.view'] }
    const registrations: Record<string, unknown> = {
      searchService: { search },
      searchIndexer: { getEntityConfig: () => config, getAllEntityConfigs: () => [config] },
      rbacService: { loadOrganizationAcls },
    }
    mockCreateRequestContainer.mockResolvedValue({
      hasRegistration: (name: string) => name in registrations,
      resolve: (name: string) => registrations[name],
    })

    const response = await handler(new Request(`http://localhost${path}?q=item`))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      results: [result('parent-item', 'parent'), result('child-item', 'readable-child')],
    })
    expect(loadOrganizationAcls).toHaveBeenCalledWith('user-1', 't1', orgIds)
    expect(search).toHaveBeenCalledWith('item', expect.objectContaining({
      tenantId: 't1',
      organizationIds: ['parent', 'readable-child'],
    }))
    expect(search.mock.calls[0][1].organizationId).toBeUndefined()
  })

  test('returns an empty result when the resolved scope belongs to another tenant', async () => {
    const search = jest.fn()
    mockCreateRequestContainer.mockResolvedValue(createSearchContainer({ search }))
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'parent', tenantId: 't2', filterIds: orgIds, allowedIds: orgIds,
    })
    const response = await handler(new Request(`http://localhost${path}?q=item`))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ results: [] })
    expect(search).not.toHaveBeenCalled()
  })
})
