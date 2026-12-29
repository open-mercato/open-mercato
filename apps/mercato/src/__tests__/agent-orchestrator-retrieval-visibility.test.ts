import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { SearchService } from '@open-mercato/search'
import { resolveConfiguredResultFilter } from '@open-mercato/search/lib/result-visibility'
import type { SearchResult, SearchStrategy } from '@open-mercato/search/types'
import {
  DOCUMENT_SECTION_SEARCH_ENTITY_ID,
  filterVisibleDocumentSections,
  searchConfig as attachmentsSearchConfig,
} from '@open-mercato/core/modules/attachments/search'
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { ContextResolverImpl } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/context/contextResolver'
import {
  registerContextModule,
  retrievalProvenance,
} from '@open-mercato/enterprise/modules/agent_orchestrator/lib/context/registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback: string) => fallback })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  resolveQueryIndexSearchScope: jest.fn(async () => ({
    searchableEntityTypes: ['attachments:attachment_document_section'],
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: [],
  })),
  filterQueryIndexSearchRecords: jest.fn(async (_em: unknown, _scope: unknown, candidates: unknown[]) => candidates),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'

const OWNER_USER = '55555555-5555-4555-8555-555555555551'
const READER_USER = '55555555-5555-4555-8555-555555555552'
const NO_ATTACH_USER = '55555555-5555-4555-8555-555555555553'
const SUPERADMIN_USER = '55555555-5555-4555-8555-555555555554'
const NARROW_AGENT_READER = '55555555-5555-4555-8555-555555555555'
const NARROW_AGENT_NO_ATTACH = '55555555-5555-4555-8555-555555555556'

const PRIVATE_DOC_ID = '66666666-6666-4666-8666-666666666661'
const ATTACHMENT_ALLOWED = '77777777-7777-4777-8777-777777777771'
const ATTACHMENT_DENIED_SAME_ORG = '77777777-7777-4777-8777-777777777772'
const ATTACHMENT_OTHER_ORG = '77777777-7777-4777-8777-777777777773'

const SECTION_ALLOWED = '88888888-8888-4888-8888-888888888881'
const SECTION_DENIED_SAME_ORG = '88888888-8888-4888-8888-888888888882'
const SECTION_OTHER_ORG = '88888888-8888-4888-8888-888888888883'

const SNIPPET_ALLOWED = 'ALLOWED_LIBRARY_CLAUSE_8_12_MARKER'
const SNIPPET_DENIED_SAME_ORG = 'SECRET_SAME_ORG_PRIVATE_DOC_MARKER'
const SNIPPET_OTHER_ORG = 'SECRET_OTHER_ORG_TENANT_DOC_MARKER'

const CAPABILITY = 'test.retrieval_real_search_visibility'
const PARTITION_CODE = 'rulebooks'

type RbacFixture = Record<string, { isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>

const SECTION_ROWS = [
  { id: SECTION_ALLOWED, attachmentId: ATTACHMENT_ALLOWED, tenantId: TENANT_ID, organizationId: ORG_A },
  { id: SECTION_DENIED_SAME_ORG, attachmentId: ATTACHMENT_DENIED_SAME_ORG, tenantId: TENANT_ID, organizationId: ORG_A },
  { id: SECTION_OTHER_ORG, attachmentId: ATTACHMENT_OTHER_ORG, tenantId: TENANT_ID, organizationId: ORG_B },
]

const ATTACHMENT_ROWS = [
  {
    id: ATTACHMENT_ALLOWED,
    entityId: 'attachments:library',
    recordId: 'library-allowed-1',
    partitionCode: PARTITION_CODE,
    tenantId: TENANT_ID,
    organizationId: ORG_A,
    fileName: 'allowed-library.txt',
    mimeType: 'text/plain',
  },
  {
    id: ATTACHMENT_DENIED_SAME_ORG,
    entityId: 'documents:document',
    recordId: PRIVATE_DOC_ID,
    partitionCode: PARTITION_CODE,
    tenantId: TENANT_ID,
    organizationId: ORG_A,
    fileName: 'private-owner-only.txt',
    mimeType: 'text/plain',
  },
  {
    id: ATTACHMENT_OTHER_ORG,
    entityId: 'attachments:library',
    recordId: 'library-other-org-1',
    partitionCode: PARTITION_CODE,
    tenantId: TENANT_ID,
    organizationId: ORG_B,
    fileName: 'other-org-library.txt',
    mimeType: 'text/plain',
  },
]

const PARTITION_ROWS = [
  {
    code: PARTITION_CODE,
    tenantId: TENANT_ID,
    organizationId: null,
    isPublic: false,
    accessResolverRequirements: [],
  },
]

const RBAC_FIXTURES: RbacFixture = {
  [OWNER_USER]: {
    isSuperAdmin: false,
    features: ['attachments.view', 'documents.view', 'documents.manage'],
    organizations: [ORG_A],
  },
  [READER_USER]: {
    isSuperAdmin: false,
    features: ['attachments.view', 'search.view'],
    organizations: [ORG_A],
  },
  [NO_ATTACH_USER]: {
    isSuperAdmin: false,
    features: ['customers.deals.view', 'search.view'],
    organizations: [ORG_A],
  },
  [SUPERADMIN_USER]: {
    isSuperAdmin: true,
    features: ['*'],
    organizations: null,
  },
  [NARROW_AGENT_READER]: {
    isSuperAdmin: false,
    features: ['attachments.view'],
    organizations: [ORG_A],
  },
  [NARROW_AGENT_NO_ATTACH]: {
    isSuperAdmin: false,
    features: ['customers.deals.view'],
    organizations: [ORG_A],
  },
}

function makeRbacService(fixtures: RbacFixture) {
  const resolveEntry = (subject: string) => fixtures[subject] ?? { isSuperAdmin: false, features: [], organizations: [] }
  return {
    async loadAcl(subject: string) {
      const entry = resolveEntry(subject)
      return {
        isSuperAdmin: entry.isSuperAdmin,
        features: [...entry.features],
        organizations: entry.organizations ? [...entry.organizations] : null,
      }
    },
    async getEffectiveFeatures(subject: string) {
      return [...resolveEntry(subject).features]
    },
    async getGrantedFeatures(subject: string) {
      return [...resolveEntry(subject).features]
    },
    async userHasAllFeatures(subject: string, required: string[]) {
      const entry = resolveEntry(subject)
      if (entry.isSuperAdmin) return true
      return required.every((feature) => entry.features.includes(feature))
    },
  }
}

function makeFakeEm(): EntityManager {
  return {
    create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  } as unknown as EntityManager
}

function buildSearchHits(options: { tagOtherOrgWithOrgA?: boolean } = {}): SearchResult[] {
  return [
    {
      entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
      recordId: SECTION_ALLOWED,
      score: 0.95,
      source: 'tokens',
      organizationId: ORG_A,
      presenter: { title: 'Clause 8.12 Allowed', subtitle: SNIPPET_ALLOWED },
    },
    {
      entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
      recordId: SECTION_DENIED_SAME_ORG,
      score: 0.9,
      source: 'tokens',
      organizationId: ORG_A,
      presenter: { title: 'Private Annex', subtitle: SNIPPET_DENIED_SAME_ORG },
    },
    {
      entityId: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
      recordId: SECTION_OTHER_ORG,
      score: 0.85,
      source: 'tokens',
      organizationId: options.tagOtherOrgWithOrgA ? ORG_A : ORG_B,
      presenter: { title: 'Other Org Handbook', subtitle: SNIPPET_OTHER_ORG },
    },
  ]
}

function createHarness(options: { tagOtherOrgWithOrgA?: boolean } = {}) {
  const sectionEntityConfig = attachmentsSearchConfig.entities.find(
    (entry) => entry.entityId === DOCUMENT_SECTION_SEARCH_ENTITY_ID,
  )
  if (!sectionEntityConfig) {
    throw new Error('attachments searchConfig is missing attachment_document_section')
  }

  const hits = buildSearchHits(options)
  const strategy: SearchStrategy = {
    id: 'tokens',
    name: 'Tokens Integration Stub',
    priority: 10,
    isAvailable: async () => true,
    ensureReady: async () => undefined,
    search: jest.fn(async () => hits),
    index: async () => undefined,
    delete: async () => undefined,
    bulkIndex: async () => undefined,
    purge: async () => undefined,
  }

  const searchIndexer = {
    getEntityConfig: (entityId: string) =>
      entityId === DOCUMENT_SECTION_SEARCH_ENTITY_ID ? sectionEntityConfig : undefined,
    getAllEntityConfigs: () => [sectionEntityConfig],
  }

  const searchService = new SearchService({
    strategies: [strategy],
    defaultStrategies: ['tokens'],
    resolveResultFilter: (entityId) => resolveConfiguredResultFilter(searchIndexer.getEntityConfig(entityId)),
  })

  const em = makeFakeEm()
  const rbacService = makeRbacService(RBAC_FIXTURES)
  const services: Record<string, unknown> = {
    em,
    rbacService,
    searchService,
    searchIndexer,
    queryEngine: { query: jest.fn(async () => ({ items: [], total: 0 })) },
  }

  const container = {
    hasRegistration: (name: string) => Object.prototype.hasOwnProperty.call(services, name),
    resolve: (name: string) => {
      if (!Object.prototype.hasOwnProperty.call(services, name)) {
        throw new Error(`[internal] unexpected service lookup: ${name}`)
      }
      return services[name]
    },
  } as unknown as AwilixContainer

  return {
    em,
    container,
    resolver: new ContextResolverImpl(container),
    searchStrategy: strategy,
  }
}

function filterIdsFromWhere(where: Record<string, unknown> | undefined, field: string): string[] | null {
  const value = where?.[field]
  if (typeof value === 'string') return [value]
  if (value && typeof value === 'object' && Array.isArray((value as { $in?: unknown }).$in)) {
    return (value as { $in: string[] }).$in
  }
  return null
}

describe('Agent Orchestrator ContextResolver + real SearchService + real filterVisibleDocumentSections integration', () => {
  beforeAll(() => {
    registerModules([
      { id: 'attachments' },
      { id: 'documents' },
      { id: 'search' },
      { id: 'customers' },
      { id: 'agent_orchestrator' },
    ] as never)
    registerContextModule({
      capability: CAPABILITY,
      sources: [
        {
          kind: 'retrieval',
          tier: 'optional',
          entityType: DOCUMENT_SECTION_SEARCH_ENTITY_ID,
          entityTypes: [DOCUMENT_SECTION_SEARCH_ENTITY_ID],
          priority: 10,
          fields: [],
          limit: 20,
          provenance: retrievalProvenance(),
        },
      ],
    })
  })

  afterAll(() => {
    registerModules([])
  })

  beforeEach(() => {
    registerAttachmentAccessResolvers([
      {
        moduleId: 'documents',
        resolvers: [
          {
            id: 'documents.document-attachments',
            targetPartition: '*',
            targetEntity: 'documents:document',
            async resolve({ subject, attachment }) {
              if (attachment.recordId !== PRIVATE_DOC_ID) return { ok: false, status: 404, reason: 'document_not_found' }
              const allowed =
                subject.isSuperAdmin ||
                subject.auth.sub === OWNER_USER ||
                subject.userFeatures.includes('documents.manage')
              return allowed ? { ok: true } : { ok: false, status: 404, reason: 'document_not_found' }
            },
          },
        ],
        protectedTargets: [
          {
            resolverId: 'documents.document-attachments',
            targetPartition: '*',
            targetEntity: 'documents:document',
          },
        ],
        enforcesOwnerAccessOnDirectReads: true,
      },
    ])

    jest.mocked(findWithDecryption).mockReset().mockImplementation((async (
      _em: unknown,
      entity: { name: string },
      where?: Record<string, unknown>,
    ) => {
      if (entity.name === 'AttachmentDocumentSection') {
        const ids = filterIdsFromWhere(where, 'id')
        const tenantId = typeof where?.tenantId === 'string' ? where.tenantId : null
        return SECTION_ROWS.filter(
          (row) => (!ids || ids.includes(row.id)) && (!tenantId || row.tenantId === tenantId),
        )
      }
      if (entity.name === 'Attachment') {
        const ids = filterIdsFromWhere(where, 'id')
        const tenantId = typeof where?.tenantId === 'string' ? where.tenantId : null
        return ATTACHMENT_ROWS.filter(
          (row) => (!ids || ids.includes(row.id)) && (!tenantId || row.tenantId === tenantId),
        )
      }
      if (entity.name === 'AttachmentPartition') {
        const codes = filterIdsFromWhere(where, 'code')
        return PARTITION_ROWS.filter((row) => !codes || codes.includes(row.code))
      }
      return []
    }) as unknown as typeof findWithDecryption)
  })

  afterEach(() => {
    registerAttachmentAccessResolvers([])
  })

  it('wires the real attachments visibility filter into SearchService', () => {
    const config = attachmentsSearchConfig.entities.find(
      (entry) => entry.entityId === DOCUMENT_SECTION_SEARCH_ENTITY_ID,
    )
    expect(config?.filterResults).toBe(filterVisibleDocumentSections)
  })

  it('fails closed when viewerContext is omitted — no section IDs or snippets leak into retrieve() or assemble()', async () => {
    const { em, resolver } = createHarness()

    const snippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      capability: CAPABILITY,
    })
    const assembled = await resolver.assemble(em, {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      agentRunId: RUN_ID,
      capability: CAPABILITY,
      budget: 4000,
    })

    expect(snippets).toEqual([])
    expect(assembled.citableSources).toEqual([])
    expect(assembled.untrustedSpans).toEqual([])
    expect(assembled.bundle.routedSources).toEqual([])

    const serialized = JSON.stringify({ snippets, assembled })
    for (const secret of [
      SECTION_ALLOWED,
      SECTION_DENIED_SAME_ORG,
      SECTION_OTHER_ORG,
      SNIPPET_ALLOWED,
      SNIPPET_DENIED_SAME_ORG,
      SNIPPET_OTHER_ORG,
    ]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('returns only the allowed Org A section for a same-org reader and keeps denied same-org and other-org IDs/snippets out of retrieve() and assemble()', async () => {
    const { em, resolver } = createHarness()
    const viewerContext = {
      userId: READER_USER,
      invoker: { kind: 'user' as const, userId: READER_USER },
    }

    const snippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      capability: CAPABILITY,
      viewerContext,
    })
    const assembled = await resolver.assemble(em, {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      agentRunId: RUN_ID,
      capability: CAPABILITY,
      budget: 4000,
      viewerContext,
    })

    expect(snippets.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])
    expect(snippets[0]?.snippet).toContain(SNIPPET_ALLOWED)
    expect(assembled.citableSources.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])
    expect(assembled.untrustedSpans).toHaveLength(1)
    expect(assembled.untrustedSpans[0]?.text).toContain(SNIPPET_ALLOWED)
    expect(assembled.bundle.routedSources.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])

    const serialized = JSON.stringify({ snippets, assembled })
    for (const denied of [
      SECTION_DENIED_SAME_ORG,
      SECTION_OTHER_ORG,
      SNIPPET_DENIED_SAME_ORG,
      SNIPPET_OTHER_ORG,
    ]) {
      expect(serialized).not.toContain(denied)
    }
  })

  it('drops an other-organization section inside filterVisibleDocumentSections even if a stale search hit carries Org A', async () => {
    const { em, resolver } = createHarness({ tagOtherOrgWithOrgA: true })
    const viewerContext = {
      userId: OWNER_USER,
      invoker: { kind: 'user' as const, userId: OWNER_USER },
    }

    const snippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      capability: CAPABILITY,
      viewerContext,
    })
    const assembled = await resolver.assemble(em, {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      agentRunId: RUN_ID,
      capability: CAPABILITY,
      budget: 4000,
      viewerContext,
    })

    // Authorized owner in Org A sees both Org A sections (library + private owned document),
    // but NEVER the Org B section even when the search strategy tagged it with stale ORG_A.
    expect(snippets.map((entry) => entry.locator).sort()).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_DENIED_SAME_ORG}`,
    ].sort())
    expect(assembled.citableSources.map((entry) => entry.locator).sort()).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_DENIED_SAME_ORG}`,
    ].sort())

    const serialized = JSON.stringify({ snippets, assembled })
    expect(serialized).not.toContain(SECTION_OTHER_ORG)
    expect(serialized).not.toContain(SNIPPET_OTHER_ORG)
  })

  it('clamps superadmin + narrow runAs principal under toolAcl: intersect so denied same-org and other-org sections never leak', async () => {
    const { em, resolver } = createHarness({ tagOtherOrgWithOrgA: true })
    const viewerContext = {
      userId: SUPERADMIN_USER,
      invoker: { kind: 'user' as const, userId: SUPERADMIN_USER },
      runAs: { agentUserId: NARROW_AGENT_READER, onBehalfOfUserId: SUPERADMIN_USER },
      agentEntry: {
        principal: {
          roleFeatures: ['attachments.view'],
          toolAcl: 'intersect' as const,
        },
      },
    }

    const snippets = await resolver.retrieve(em, 'clause', {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      capability: CAPABILITY,
      viewerContext,
    })
    const assembled = await resolver.assemble(em, {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      agentRunId: RUN_ID,
      capability: CAPABILITY,
      budget: 4000,
      viewerContext,
    })

    // Superadmin is clamped to non-superadmin with ['attachments.view'] only:
    // the private document resolver denies SECTION_DENIED_SAME_ORG and org scoping denies SECTION_OTHER_ORG.
    expect(snippets.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])
    expect(assembled.citableSources.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])
    expect(assembled.untrustedSpans.map((entry) => entry.locator)).toEqual([
      `${DOCUMENT_SECTION_SEARCH_ENTITY_ID}:${SECTION_ALLOWED}`,
    ])

    const serialized = JSON.stringify({ snippets, assembled })
    for (const denied of [
      SECTION_DENIED_SAME_ORG,
      SECTION_OTHER_ORG,
      SNIPPET_DENIED_SAME_ORG,
      SNIPPET_OTHER_ORG,
    ]) {
      expect(serialized).not.toContain(denied)
    }
  })

  it('returns zero sections when runAs narrows away attachments.view or when the caller lacks attachments.view', async () => {
    const { em, resolver, searchStrategy } = createHarness()

    const cases = [
      {
        label: 'caller without attachments.view',
        viewerContext: {
          userId: NO_ATTACH_USER,
          invoker: { kind: 'user' as const, userId: NO_ATTACH_USER },
        },
      },
      {
        label: 'superadmin narrowed by runAs without attachments.view',
        viewerContext: {
          userId: SUPERADMIN_USER,
          invoker: { kind: 'user' as const, userId: SUPERADMIN_USER },
          runAs: { agentUserId: NARROW_AGENT_NO_ATTACH, onBehalfOfUserId: SUPERADMIN_USER },
          agentEntry: {
            principal: {
              roleFeatures: ['customers.deals.view'],
              toolAcl: 'intersect' as const,
            },
          },
        },
      },
    ]

    for (const entry of cases) {
      const snippets = await resolver.retrieve(em, 'clause', {
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        capability: CAPABILITY,
        viewerContext: entry.viewerContext,
      })
      const assembled = await resolver.assemble(em, {
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        agentRunId: RUN_ID,
        capability: CAPABILITY,
        budget: 4000,
        viewerContext: entry.viewerContext,
      })

      expect(snippets).toEqual([])
      expect(assembled.citableSources).toEqual([])
      expect(assembled.untrustedSpans).toEqual([])
      expect(assembled.bundle.routedSources).toEqual([])

      const serialized = JSON.stringify({ snippets, assembled })
      for (const secret of [
        SECTION_ALLOWED,
        SECTION_DENIED_SAME_ORG,
        SECTION_OTHER_ORG,
        SNIPPET_ALLOWED,
        SNIPPET_DENIED_SAME_ORG,
        SNIPPET_OTHER_ORG,
      ]) {
        expect(serialized).not.toContain(secret)
      }
    }

    expect(searchStrategy.search).not.toHaveBeenCalled()
  })
})
