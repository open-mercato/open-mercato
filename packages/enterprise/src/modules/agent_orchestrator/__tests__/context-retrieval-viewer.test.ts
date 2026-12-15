/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { QueryEngine, QueryOptions, QueryResult } from '@open-mercato/shared/lib/query/types'
import type { SearchEntityConfig, SearchResult, SearchViewer } from '@open-mercato/shared/modules/search'
import type { SearchEntityConfigLookup } from '@open-mercato/shared/lib/search/entityAccess'
import { DOCUMENT_SECTION_SEARCH_ENTITY_ID } from '@open-mercato/core/modules/attachments/search'
import { ContextResolverImpl } from '../lib/context/contextResolver'
import {
  entityProvenance,
  registerContextModule,
  retrievalProvenance,
  type ContextModule,
  type ContextSourceDecl,
} from '../lib/context/registry'
import { readRetrievalSource } from '../lib/context/retrievalSource'
import {
  buildRetrievalSearchViewer,
  createEffectiveAclViewerContainer,
} from '../lib/context/retrievalViewer'
import type { EffectiveToolAcl } from '../lib/identity/resolveEffectiveToolAcl'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const HUMAN = '33333333-3333-4333-8333-333333333333'
const AGENT_USER = '44444444-4444-4444-8444-444444444444'
const API_KEY_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const SECTION_ALLOWED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SECTION_DENIED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const CAPABILITY = 'test.retrieval_viewer.capability'
const MANDATORY_ENTITY = 'test:viewer_subject'
const DEAL_ENTITY = 'customers:customer_deal'

const TEST_MODULE: ContextModule = {
  capability: CAPABILITY,
  sources: [
    {
      kind: 'entity',
      tier: 'mandatory',
      entityType: MANDATORY_ENTITY,
      priority: 0,
      fields: ['id', 'title'],
      provenance: entityProvenance(MANDATORY_ENTITY),
    },
    {
      kind: 'retrieval',
      tier: 'optional',
      entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
      entityTypes: [DOCUMENT_SECTION_SEARCH_ENTITY_ID, DEAL_ENTITY],
      priority: 10,
      fields: [],
      limit: 10,
      provenance: retrievalProvenance(),
    },
  ],
}

beforeAll(() => {
  registerContextModule(TEST_MODULE)
})

function createFakeEm() {
  const pending: Array<Record<string, unknown>> = []
  let seq = 0
  const em = {
    create(_entity: unknown, data: Record<string, unknown>) {
      return { ...data }
    },
    persist(row: Record<string, unknown>) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `bundle-${++seq}`
      }
    },
  }
  return em as unknown as EntityManager
}

type SearchCall = {
  query: string
  options: {
    tenantId: string
    organizationId?: string | null
    entityTypes?: string[]
    limit?: number
    viewer?: SearchViewer
  }
}

type Grants = {
  features: string[]
  isSuperAdmin: boolean
  organizations?: string[] | null
  effectiveFeatures?: string[]
}

function makeSearchIndexer(configs: SearchEntityConfig[]): SearchEntityConfigLookup {
  const byId = new Map(configs.map((config) => [String(config.entityId), config]))
  return {
    getEntityConfig: (entityId: string) => byId.get(entityId),
    getAllEntityConfigs: () => configs,
  }
}

function makeRbac(grantsByUser: Record<string, Grants | Error>) {
  const resolveGrants = (userId: string): Grants => {
    const entry = grantsByUser[userId]
    if (entry instanceof Error) throw entry
    return entry ?? { features: [], isSuperAdmin: false, organizations: [ORG] }
  }
  const loadAcl = jest.fn(async (userId: string) => {
    const g = resolveGrants(userId)
    return {
      isSuperAdmin: g.isSuperAdmin,
      features: [...g.features],
      organizations: g.organizations === undefined ? [ORG] : g.organizations,
    }
  })
  const loadAclWithEntityManager = jest.fn(async (_em: unknown, userId: string) => loadAcl(userId))
  const getEffectiveFeatures = jest.fn(async (userId: string) => {
    const g = resolveGrants(userId)
    return [...(g.effectiveFeatures ?? g.features)]
  })
  const getGrantedFeatures = jest.fn(async (userId: string) => {
    const g = resolveGrants(userId)
    return [...g.features]
  })
  const getGrantedFeaturesWithEntityManager = jest.fn(async (_em: unknown, userId: string) => getGrantedFeatures(userId))
  const userHasAllFeatures = jest.fn(async (userId: string, required: string[]) => {
    const g = resolveGrants(userId)
    if (g.isSuperAdmin) return true
    return required.every((feature) => g.features.includes(feature))
  })
  const userHasAllFeaturesWithEntityManager = jest.fn(
    async (_em: unknown, userId: string, required: string[]) => userHasAllFeatures(userId, required),
  )

  return {
    loadAcl,
    loadAclWithEntityManager,
    getEffectiveFeatures,
    getGrantedFeatures,
    getGrantedFeaturesWithEntityManager,
    userHasAllFeatures,
    userHasAllFeaturesWithEntityManager,
  }
}

function makeContainer(opts: {
  searchCalls: SearchCall[]
  searchResults?: SearchResult[]
  onSearch?: (query: string, options: SearchCall['options']) => Promise<SearchResult[]> | SearchResult[]
  searchIndexer?: SearchEntityConfigLookup
  rbac?: ReturnType<typeof makeRbac>
}): AwilixContainer {
  const queryEngine: QueryEngine = {
    async query<T = unknown>(_entity: string, _queryOpts: QueryOptions = {}): Promise<QueryResult<T>> {
      return {
        items: [{ id: 'subject-1', title: 'Regulation section lookup' }] as unknown as T[],
        page: 1,
        pageSize: 100,
        total: 1,
      }
    },
  }
  const searchService = {
    async search(query: string, options: SearchCall['options']): Promise<SearchResult[]> {
      opts.searchCalls.push({ query, options })
      if (opts.onSearch) return opts.onSearch(query, options)
      return opts.searchResults ?? []
    },
  }
  const registry = new Map<string, unknown>([
    ['queryEngine', queryEngine],
    ['searchService', searchService],
  ])
  if (opts.searchIndexer) registry.set('searchIndexer', opts.searchIndexer)
  if (opts.rbac) registry.set('rbacService', opts.rbac)

  return {
    hasRegistration(name: string) {
      return registry.has(name)
    },
    resolve(name: string) {
      if (!registry.has(name)) throw new Error(`[internal] unexpected resolve("${name}")`)
      return registry.get(name)
    },
  } as unknown as AwilixContainer
}

describe('readRetrievalSource viewer forwarding and coarse entity ACL', () => {
  const retrievalSource: ContextSourceDecl = {
    kind: 'retrieval',
    tier: 'optional',
    entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
    entityTypes: [DOCUMENT_SECTION_SEARCH_ENTITY_ID, DEAL_ENTITY],
    priority: 10,
    fields: [],
    limit: 10,
    provenance: retrievalProvenance(),
  }

  it('forwards viewer to searchService.search and defaults viewer.container to the DI container', async () => {
    const searchCalls: SearchCall[] = []
    const container = makeContainer({
      searchCalls,
      searchResults: [
        {
          entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
          recordId: SECTION_ALLOWED,
          score: 0.92,
          source: 'tokens',
          presenter: { title: 'Section 1.1', subtitle: 'policy.pdf' },
        },
      ],
    })

    const hits = await readRetrievalSource(container, retrievalSource, 'policy', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: { auth: { sub: HUMAN, userId: HUMAN, tenantId: TENANT, orgId: ORG, features: ['attachments.view'] } },
    })

    expect(hits).toHaveLength(1)
    expect(hits[0].locator).toBe(`${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`)
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].options.viewer?.auth.sub).toBe(HUMAN)
    expect(searchCalls[0].options.viewer?.container).toBe(container)
  })

  it('omits viewer when not supplied on RetrievalScope (fail-closed backward compatibility)', async () => {
    const searchCalls: SearchCall[] = []
    const container = makeContainer({ searchCalls, searchResults: [] })

    await readRetrievalSource(container, retrievalSource, 'policy', {
      tenantId: TENANT,
      organizationId: ORG,
    })

    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].options).not.toHaveProperty('viewer')
  })

  it('narrows entityTypes by viewer effective ACL when searchIndexer is registered and short-circuits when none are readable', async () => {
    const searchCalls: SearchCall[] = []
    const indexer = makeSearchIndexer([
      { entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, enabled: true, aclFeatures: ['attachments.view'] },
      { entityId: DEAL_ENTITY, enabled: true, aclFeatures: ['customers.deals.view'] },
    ])
    const container = makeContainer({
      searchCalls,
      searchIndexer: indexer,
      searchResults: [
        // Strategy ignores entityTypes and returns an unauthorized section alongside an authorized deal.
        { entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, recordId: SECTION_DENIED, score: 0.99, source: 'tokens' },
        { entityId: DEAL_ENTITY, recordId: 'deal-1', score: 0.8, source: 'tokens', presenter: { title: 'Acme' } },
      ],
    })

    // Viewer has only customers.deals.view (not attachments.view)
    const hits = await readRetrievalSource(container, retrievalSource, 'acme', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: {
        auth: {
          sub: HUMAN,
          userId: HUMAN,
          tenantId: TENANT,
          orgId: ORG,
          features: ['customers.deals.view'],
          isSuperAdmin: false,
        },
        container,
      },
    })

    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].options.entityTypes).toEqual([DEAL_ENTITY])
    // Post-search defense-in-depth also drops the unauthorized document section hit
    expect(hits.map((hit) => hit.locator)).toEqual([`${DEAL_ENTITY}:deal-1`])

    // Viewer with no matching features short-circuits before calling searchService.search
    searchCalls.length = 0
    const emptyHits = await readRetrievalSource(container, retrievalSource, 'acme', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: {
        auth: { sub: HUMAN, userId: HUMAN, tenantId: TENANT, orgId: ORG, features: [], isSuperAdmin: false },
        container,
      },
    })
    expect(emptyHits).toEqual([])
    expect(searchCalls).toHaveLength(0)
  })

  it('loads ACL from rbacService when viewer.auth.features is omitted and fails closed if rbacService is absent', async () => {
    const searchCalls: SearchCall[] = []
    const indexer = makeSearchIndexer([
      { entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, enabled: true, aclFeatures: ['attachments.view'] },
    ])
    const rbac = makeRbac({
      [HUMAN]: { features: ['attachments.view'], isSuperAdmin: false },
    })
    const containerWithRbac = makeContainer({
      searchCalls,
      searchIndexer: indexer,
      rbac,
      searchResults: [{ entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, recordId: SECTION_ALLOWED, score: 0.8, source: 'tokens' }],
    })

    const hits = await readRetrievalSource(containerWithRbac, retrievalSource, 'policy', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: { auth: { sub: HUMAN, tenantId: TENANT, orgId: ORG } },
    })
    expect(hits).toHaveLength(1)
    expect(rbac.loadAcl).toHaveBeenCalledWith(HUMAN, { tenantId: TENANT, organizationId: ORG })

    // Without rbacService -> fail closed (no entity types readable, searchService not called)
    const noRbacCalls: SearchCall[] = []
    const containerWithoutRbac = makeContainer({
      searchCalls: noRbacCalls,
      searchIndexer: indexer,
    })
    const deniedHits = await readRetrievalSource(containerWithoutRbac, retrievalSource, 'policy', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: { auth: { sub: HUMAN, tenantId: TENANT, orgId: ORG } },
    })
    expect(deniedHits).toEqual([])
    expect(noRbacCalls).toHaveLength(0)

    // Organization-restricted viewer outside scope -> fail closed
    const otherOrgCalls: SearchCall[] = []
    const otherOrgRbac = makeRbac({
      [HUMAN]: { features: ['attachments.view'], isSuperAdmin: false, organizations: ['99999999-9999-4999-8999-999999999999'] },
    })
    const otherOrgContainer = makeContainer({
      searchCalls: otherOrgCalls,
      searchIndexer: indexer,
      rbac: otherOrgRbac,
    })
    const otherOrgHits = await readRetrievalSource(otherOrgContainer, retrievalSource, 'policy', {
      tenantId: TENANT,
      organizationId: ORG,
      viewer: { auth: { sub: HUMAN, tenantId: TENANT, orgId: ORG } },
    })
    expect(otherOrgHits).toEqual([])
    expect(otherOrgCalls).toHaveLength(0)
  })
})

describe('buildRetrievalSearchViewer & effective-ACL RBAC clamping', () => {
  it('returns undefined (fail-closed) when caller identity is missing even if runAs is present', async () => {
    const rbac = makeRbac({
      [AGENT_USER]: { features: ['attachments.view'], isSuperAdmin: false },
    })
    const container = makeContainer({ searchCalls: [], rbac })

    expect(
      await buildRetrievalSearchViewer(container, {
        tenantId: TENANT,
        organizationId: ORG,
        capability: CAPABILITY,
        viewerContext: {
          userId: '',
          runAs: { agentUserId: AGENT_USER, onBehalfOfUserId: null },
        },
      }),
    ).toBeUndefined()

    expect(
      await buildRetrievalSearchViewer(container, {
        tenantId: TENANT,
        organizationId: ORG,
        capability: CAPABILITY,
        viewerContext: {
          userId: '   ',
          invoker: null,
        },
      }),
    ).toBeUndefined()
  })

  it('builds an API-key viewer without userId and re-resolves ACL when pre-resolved ACL subject mismatches', async () => {
    const rbac = makeRbac({
      [`api_key:${API_KEY_ID}`]: { features: ['attachments.view'], isSuperAdmin: false },
      [HUMAN]: { features: ['attachments.view', 'documents.manage'], isSuperAdmin: true },
    })
    const container = makeContainer({ searchCalls: [], rbac })

    const viewer = await buildRetrievalSearchViewer(container, {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext: {
        // Mismatched userId vs api_key invoker -> must NOT reuse HUMAN's superadmin ACL
        userId: HUMAN,
        invoker: { kind: 'api_key', apiKeyId: API_KEY_ID, ownerUserId: HUMAN },
        effectiveAcl: { features: [], isSuperAdmin: true, mode: 'caller' },
      },
    })

    expect(viewer).toBeDefined()
    expect(viewer?.auth).toMatchObject({
      sub: `api_key:${API_KEY_ID}`,
      tenantId: TENANT,
      orgId: ORG,
      isApiKey: true,
      keyId: API_KEY_ID,
      features: ['attachments.view'],
      isSuperAdmin: false,
    })
    expect(viewer?.auth.userId).toBeUndefined()
  })

  it('under toolAcl: intersect + runAs, collapses super-admin caller and clamps viewer.container rbacService reads', async () => {
    const rbac = makeRbac({
      [HUMAN]: {
        features: ['*'],
        isSuperAdmin: true,
        organizations: [ORG],
        effectiveFeatures: ['attachments.view', 'documents.view', 'documents.manage', 'sales.orders.view'],
      },
      [AGENT_USER]: {
        features: ['attachments.view', 'documents.view'],
        isSuperAdmin: false,
        organizations: [ORG],
      },
    })
    const container = makeContainer({ searchCalls: [], rbac })

    const viewer = await buildRetrievalSearchViewer(container, {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext: {
        userId: HUMAN,
        invoker: { kind: 'user', userId: HUMAN },
        runAs: { agentUserId: AGENT_USER, onBehalfOfUserId: HUMAN },
        agentEntry: { principal: { roleFeatures: ['attachments.view', 'documents.view'], toolAcl: 'intersect' } },
      },
    })

    expect(viewer).toBeDefined()
    expect(viewer?.auth).toMatchObject({
      sub: HUMAN,
      userId: HUMAN,
      tenantId: TENANT,
      orgId: ORG,
      isSuperAdmin: false,
      features: ['attachments.view', 'documents.view'],
    })

    // Visibility hooks resolving rbacService from viewer.container must see the clamped ACL
    const viewerRbac = (viewer?.container as AwilixContainer).resolve('rbacService') as ReturnType<typeof makeRbac>
    const loadedAcl = await viewerRbac.loadAcl(HUMAN)
    expect(loadedAcl.isSuperAdmin).toBe(false)
    expect(loadedAcl.features).toEqual(['attachments.view', 'documents.view'])
    expect(loadedAcl.organizations).toEqual([ORG])

    const effectiveFeatures = await viewerRbac.getEffectiveFeatures(HUMAN)
    expect(effectiveFeatures).toEqual(['attachments.view', 'documents.view'])

    expect(await viewerRbac.userHasAllFeatures(HUMAN, ['documents.manage'])).toBe(false)
    expect(await viewerRbac.userHasAllFeatures(HUMAN, ['attachments.view'])).toBe(true)

    // Unrelated subject lookup passes through unclamped
    const otherAcl = await viewerRbac.loadAcl(AGENT_USER)
    expect(otherAcl.features).toEqual(['attachments.view', 'documents.view'])
  })

  it('fails closed (returns undefined) when principal.required is true and runAs is missing', async () => {
    const rbac = makeRbac({ [HUMAN]: { features: ['attachments.view'], isSuperAdmin: false } })
    const container = makeContainer({ searchCalls: [], rbac })

    const viewer = await buildRetrievalSearchViewer(container, {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext: {
        userId: HUMAN,
        agentEntry: { principal: { roleFeatures: ['attachments.view'], toolAcl: 'intersect', required: true } },
      },
    })

    expect(viewer).toBeUndefined()
  })

  it('builds viewers for workflow and agent_token invokers', async () => {
    const rbac = makeRbac({
      [HUMAN]: { features: ['attachments.view'], isSuperAdmin: false },
      [AGENT_USER]: { features: ['attachments.view'], isSuperAdmin: false },
    })
    const container = makeContainer({ searchCalls: [], rbac })

    const wfViewer = await buildRetrievalSearchViewer(container, {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext: {
        invoker: { kind: 'workflow', actingUserId: HUMAN },
      },
    })
    expect(wfViewer?.auth).toMatchObject({
      sub: HUMAN,
      userId: HUMAN,
      tenantId: TENANT,
      orgId: ORG,
      features: ['attachments.view'],
    })

    const tokenViewer = await buildRetrievalSearchViewer(container, {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext: {
        invoker: { kind: 'agent_token', agentUserId: AGENT_USER, onBehalfOfUserId: HUMAN, grantId: 'grant-1' },
      },
    })
    expect(tokenViewer?.auth).toMatchObject({
      sub: AGENT_USER,
      userId: AGENT_USER,
      tenantId: TENANT,
      orgId: ORG,
      features: ['attachments.view'],
    })
  })

  it('createEffectiveAclViewerContainer clamps EntityManager-scoped RBAC methods as well', async () => {
    const rbac = makeRbac({
      [HUMAN]: { features: ['attachments.view', 'documents.manage'], isSuperAdmin: true, organizations: [ORG] },
    })
    const container = makeContainer({ searchCalls: [], rbac })
    const effectiveAcl: Pick<EffectiveToolAcl, 'features' | 'isSuperAdmin'> = {
      features: ['attachments.view'],
      isSuperAdmin: false,
    }

    const wrappedContainer = createEffectiveAclViewerContainer(container, HUMAN, effectiveAcl)
    const wrappedRbac = wrappedContainer.resolve('rbacService') as ReturnType<typeof makeRbac>

    const emAcl = await wrappedRbac.loadAclWithEntityManager({} as never, HUMAN)
    expect(emAcl).toMatchObject({ isSuperAdmin: false, features: ['attachments.view'], organizations: [ORG] })
    expect(await wrappedRbac.getGrantedFeaturesWithEntityManager({} as never, HUMAN)).toEqual(['attachments.view'])
    expect(await wrappedRbac.userHasAllFeaturesWithEntityManager({} as never, HUMAN, ['documents.manage'])).toBe(false)
    expect(await wrappedRbac.userHasAllFeaturesWithEntityManager({} as never, HUMAN, ['attachments.view'])).toBe(true)
  })
})

describe('ContextResolverImpl.assemble() and retrieve() with visibility-filtered document sections', () => {
  it('passes effective-ACL viewer in assemble() and retrieve(), enabling fail-closed section visibility filters to return authorized hits', async () => {
    const searchCalls: SearchCall[] = []
    const indexer = makeSearchIndexer([
      { entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID, enabled: true, aclFeatures: ['attachments.view'] },
      { entityId: DEAL_ENTITY, enabled: true, aclFeatures: ['customers.deals.view'] },
    ])
    const rbac = makeRbac({
      [HUMAN]: {
        features: ['attachments.view', 'documents.view', 'documents.manage'],
        isSuperAdmin: false,
        organizations: [ORG],
      },
      [AGENT_USER]: {
        features: ['attachments.view', 'documents.view'],
        isSuperAdmin: false,
        organizations: [ORG],
      },
    })
    const container = makeContainer({
      searchCalls,
      searchIndexer: indexer,
      rbac,
      // Simulate SearchService.filterResultsByVisibility:
      // - no viewer -> drop all document sections (fail closed)
      // - viewer present -> inspect viewer.container rbacService to decide visibility
      onSearch: async (_query, options) => {
        const all: SearchResult[] = [
          {
            entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
            recordId: SECTION_ALLOWED,
            score: 0.9,
            source: 'tokens',
            presenter: { title: 'Clause 8.12', subtitle: 'rulebook.pdf' },
          },
          {
            entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
            recordId: SECTION_DENIED,
            score: 0.85,
            source: 'tokens',
            presenter: { title: 'Manager-only annex', subtitle: 'secret.pdf' },
          },
        ]
        if (!options.viewer) return []
        const viewerRbac = (options.viewer.container as AwilixContainer).resolve('rbacService') as ReturnType<typeof makeRbac>
        const features = await viewerRbac.getEffectiveFeatures(options.viewer.auth.sub)
        return all.filter((row) =>
          row.recordId === SECTION_ALLOWED
            ? features.includes('documents.view')
            : features.includes('documents.manage'),
        )
      },
    })
    const resolver = new ContextResolverImpl(container)
    const em = createFakeEm()

    // 1. Without viewerContext -> fail-closed (no viewer passed, 0 section hits)
    const noViewerSnippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
    })
    expect(noViewerSnippets.filter((s) => s.sourceKind === 'retrieval')).toEqual([])
    expect(searchCalls[0].options.viewer).toBeUndefined()

    // 2. With viewerContext in intersect mode -> receives SECTION_ALLOWED, NOT manager-only SECTION_DENIED
    const viewerContext = {
      userId: HUMAN,
      invoker: { kind: 'user' as const, userId: HUMAN },
      runAs: { agentUserId: AGENT_USER, onBehalfOfUserId: HUMAN },
      agentEntry: {
        principal: { roleFeatures: ['attachments.view', 'documents.view'], toolAcl: 'intersect' as const },
      },
    }
    const { citableSources } = await resolver.assemble(em, {
      tenantId: TENANT,
      organizationId: ORG,
      agentRunId: RUN_ID,
      capability: CAPABILITY,
      budget: 4000,
      viewerContext,
    })
    const retrievalCites = citableSources.filter((source) => source.sourceKind === 'retrieval')
    expect(retrievalCites.map((source) => source.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])

    const snippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT,
      organizationId: ORG,
      capability: CAPABILITY,
      viewerContext,
    })
    expect(snippets.filter((s) => s.sourceKind === 'retrieval').map((s) => s.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])
  })
})
