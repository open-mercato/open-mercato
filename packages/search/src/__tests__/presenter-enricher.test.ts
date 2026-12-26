
import type { Kysely } from 'kysely'
import type { SearchEntityConfig } from '../types'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { SearchResult } from '@open-mercato/shared/modules/search'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { decryptIndexDocForSearch } from '@open-mercato/shared/lib/encryption/indexDoc'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  isReadReplicaEligible,
  registerReadReplicaRouter,
  tagReplicaFailure,
  withReadReplica,
} from '@open-mercato/shared/lib/db/read-routing'
import { createPresenterEnricher } from '../lib/presenter-enricher'

jest.mock('@open-mercato/shared/lib/encryption/indexDoc', () => ({
  decryptIndexDocForSearch: jest.fn(),
}))

type IndexRow = {
  entity_type: string
  entity_id: string
  doc: Record<string, unknown>
}

const mockedDecryptIndexDocForSearch = jest.mocked(decryptIndexDocForSearch)

type CustomFieldDefRow = {
  entity_id: string
  key: string
  kind: string | null
}

/**
 * Build a minimal Kysely-like mock for `db.selectFrom(...).select(...).where(...).execute()` chains.
 * The presenter enricher only uses selectFrom/select/where/execute on the resolved Kysely instance,
 * so we don't need full coverage here. Rows are routed per table because the enricher reads both
 * `entity_indexes` (the docs) and `custom_field_defs` (the field kinds, issue #5968).
 */
function createKyselyMock(rows: IndexRow[], customFieldDefs: CustomFieldDefRow[] = []): Kysely<any> {
  const createChain = (result: unknown[]) => {
    const chain: any = {
      select: jest.fn(() => chain),
      where: jest.fn(() => chain),
      execute: jest.fn().mockResolvedValue(result),
    }
    return chain
  }
  const db: any = {
    selectFrom: jest.fn((table: string) => (
      String(table).startsWith('custom_field_defs') ? createChain(customFieldDefs) : createChain(rows)
    )),
  }
  return db as Kysely<any>
}

function createConfig(config: Omit<SearchEntityConfig, 'entityId'> & { entityId?: SearchEntityConfig['entityId'] }): SearchEntityConfig {
  return {
    entityId: (config.entityId ?? 'customers:person') as SearchEntityConfig['entityId'],
    ...config,
  }
}

function createResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    entityId: 'customers:person',
    recordId: 'person-1',
    score: 0.8,
    source: 'tokens',
    ...overrides,
  }
}

describe('createPresenterEnricher', () => {
  beforeEach(() => {
    mockedDecryptIndexDocForSearch.mockReset()
  })

  it.each(['throw', 'null'])('keeps protected contacts out of the read-time fallback when callbacks %s', async (failure) => {
    const doc = { id: 'person-1', name: 'Safe display name', email: 'private-contact@example.com', password_hash: 'private-password' }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)
    const unavailable = () => {
      if (failure === 'throw') throw new Error('[internal] Injected formatter failure')
      return null
    }
    const config = createConfig({
      fieldPolicy: { searchable: ['name', 'email', 'password_hash'], hashOnly: ['email'], excluded: ['password_hash'] },
      formatResult: unavailable, buildSource: unavailable,
    })
    const enrich = createPresenterEnricher(
      createKyselyMock([{ entity_type: config.entityId, entity_id: doc.id, doc }]),
      new Map([[config.entityId, config]]),
    )
    const [enriched] = await enrich([createResult()], 'tenant-1', 'org-1')
    expect(enriched.presenter?.title).toBe('Safe display name')
    expect(JSON.stringify(enriched.presenter)).not.toContain('private-')
  })

  it('answers EncryptionUnavailableError instead of the stored doc when no read key is available (D37)', async () => {
    const previous = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const unavailable = new EncryptionUnavailableError({ cause: new Error('driver down') })
      mockedDecryptIndexDocForSearch.mockRejectedValue(unavailable)
      const config = createConfig({ formatResult: async (ctx) => ({ title: String(ctx.record.name) }) })
      const enrich = createPresenterEnricher(
        createKyselyMock([{ entity_type: config.entityId, entity_id: 'person-1', doc: { id: 'person-1', name: 'enc:v1:name' } }]),
        new Map([[config.entityId, config]]),
        undefined,
        { getReadDeks: async () => [] } as never,
      )

      await expect(enrich([createResult()], 'tenant-1', 'org-1')).rejects.toBe(unavailable)
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })

  it('uses search config presenters and the stored organization scope for doc decryption', async () => {
    const decryptedDoc = {
      id: 'person-1',
      name: 'Ada Lovelace',
      organization_id: 'org-from-doc',
      'cf:nickname': 'Countess',
    }
    mockedDecryptIndexDocForSearch.mockResolvedValue(decryptedDoc)

    const queryEngine = { query: jest.fn() } as unknown as QueryEngine
    const buildSource = jest.fn().mockResolvedValue({
      text: 'Ada Lovelace',
      presenter: {
        title: 'Ada Lovelace',
        subtitle: 'Countess',
        badge: 'Person',
      },
      links: [{ href: '/backend/customers/person-1/edit', label: 'Edit', kind: 'secondary' as const }],
    })
    const resolveUrl = jest.fn().mockResolvedValue('/backend/customers/person-1')
    const config = createConfig({ buildSource, resolveUrl })

    const enrich = createPresenterEnricher(
      createKyselyMock([{ entity_type: 'customers:person', entity_id: 'person-1', doc: decryptedDoc }]),
      new Map([[config.entityId, config]]),
      queryEngine,
      {} as never,
    )

    const [enriched] = await enrich([createResult()], 'tenant-1', null)

    expect(mockedDecryptIndexDocForSearch).toHaveBeenCalledWith(
      'customers:person',
      decryptedDoc,
      { tenantId: 'tenant-1', organizationId: 'org-from-doc' },
      expect.anything(),
      expect.any(Map),
      null,
    )
    expect(buildSource).toHaveBeenCalledWith(
      expect.objectContaining({
        record: decryptedDoc,
        customFields: { nickname: 'Countess' },
        tenantId: 'tenant-1',
        organizationId: null,
        queryEngine,
      }),
    )
    expect(resolveUrl).toHaveBeenCalled()
    expect(enriched.presenter).toEqual({
      title: 'Ada Lovelace',
      subtitle: 'Countess',
      badge: 'Person',
    })
    expect(enriched.url).toBe('/backend/customers/person-1')
    expect(enriched.links).toEqual([{ href: '/backend/customers/person-1/edit', label: 'Edit', kind: 'secondary' }])
  })

  it('forwards each entity type its custom field kinds so encrypted text is not retyped (#5968)', async () => {
    const doc = { id: 'person-1', organization_id: 'org-1', 'cf:nickname': 'Countess' }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)

    const config = createConfig({ formatResult: async () => ({ title: 'Ada' }) })
    const db = createKyselyMock(
      [{ entity_type: 'customers:person', entity_id: 'person-1', doc }],
      [
        { entity_id: 'customers:person', key: 'nickname', kind: 'text' },
        { entity_id: 'customers:person', key: 'visit-count', kind: 'integer' },
        { entity_id: 'orders:order', key: 'reference', kind: 'text' },
      ],
    )

    const enrich = createPresenterEnricher(db, new Map([[config.entityId, config]]), undefined, {} as never)
    await enrich([createResult()], 'tenant-1', 'org-1')

    expect(mockedDecryptIndexDocForSearch).toHaveBeenCalledWith(
      'customers:person',
      doc,
      expect.anything(),
      expect.anything(),
      expect.any(Map),
      // Only this entity type's definitions, keyed by authored key and sanitized alias.
      { nickname: 'text', 'visit-count': 'integer', visit_count: 'integer' },
    )
  })

  it('degrades to the previous behaviour when the custom field kind lookup fails (#5968)', async () => {
    const doc = { id: 'person-1', organization_id: 'org-1' }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)

    const db = createKyselyMock([{ entity_type: 'customers:person', entity_id: 'person-1', doc }])
    const failingDb: any = {
      selectFrom: jest.fn((table: string) => {
        if (String(table).startsWith('custom_field_defs')) throw new Error('relation does not exist')
        return (db as any).selectFrom(table)
      }),
    }
    const config = createConfig({ formatResult: async () => ({ title: 'Ada' }) })

    const enrich = createPresenterEnricher(failingDb, new Map([[config.entityId, config]]), undefined, {} as never)
    const [enriched] = await enrich([createResult()], 'tenant-1', 'org-1')

    expect(enriched.presenter?.title).toBe('Ada')
    expect(mockedDecryptIndexDocForSearch).toHaveBeenCalledWith(
      'customers:person',
      doc,
      expect.anything(),
      expect.anything(),
      expect.any(Map),
      null,
    )
  })

  it('retries custom field kind loading on primary so kind-aware projection survives a replica connection error', async () => {
    const rawDoc = { id: 'person-1', organization_id: 'org-1', 'cf:external_code': '00123' }
    // Simulate kind-aware decryption: only preserves string type when the kind map marks `external_code` as `text`.
    mockedDecryptIndexDocForSearch.mockImplementation(async (_entityId, doc, _scope, _enc, _cache, kinds) => ({
      ...(doc as Record<string, unknown>),
      'cf:external_code': kinds?.external_code === 'text' ? '00123' : 123,
    }))

    const replicaError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(replicaError, 'replica:0')

    const replicaBase = createKyselyMock([{ entity_type: 'customers:person', entity_id: 'person-1', doc: rawDoc }])
    const replicaCfExec = jest.fn(async () => {
      throw replicaError
    })
    const replicaDb: any = {
      selectFrom: jest.fn((table: string) => {
        if (String(table).startsWith('custom_field_defs')) {
          const chain: any = {
            select: jest.fn(() => chain),
            where: jest.fn(() => chain),
            execute: replicaCfExec,
          }
          return chain
        }
        return (replicaBase as any).selectFrom(table)
      }),
    }

    const primaryDb = createKyselyMock(
      [{ entity_type: 'customers:person', entity_id: 'person-1', doc: rawDoc }],
      [{ entity_id: 'customers:person', key: 'external_code', kind: 'text' }],
    )

    const projectedDocs: Array<Record<string, unknown>> = []
    const config = createConfig({
      formatResult: async (ctx) => ({ title: `${typeof ctx.record['cf:external_code']}:${String(ctx.record['cf:external_code'])}` }),
    })

    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    try {
      const enrich = createPresenterEnricher(
        () => (isReadReplicaEligible() ? replicaDb : primaryDb),
        new Map([[config.entityId, config]]),
        undefined,
        {} as never,
      )
      const [enriched] = await withReadReplica(
        () => enrich([createResult()], 'tenant-1', 'org-1', {
          projectDocs: async (_entityId, docs) => {
            projectedDocs.push(...docs)
            return docs
          },
        }),
        { source: 'api' },
      )

      expect(replicaCfExec).toHaveBeenCalledTimes(1)
      expect((primaryDb as any).selectFrom).toHaveBeenCalledWith('custom_field_defs')
      expect(projectedDocs).toEqual([
        expect.objectContaining({ 'cf:external_code': '00123' }),
      ])
      expect(typeof projectedDocs[0]['cf:external_code']).toBe('string')
      expect(enriched.presenter?.title).toBe('string:00123')
    } finally {
      registerReadReplicaRouter(undefined)
    }
  })

  it('replaces empty link arrays with resolved links when url metadata is missing', async () => {
    const doc = {
      id: 'person-1',
      name: 'Ada Lovelace',
      organization_id: 'org-1',
    }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)

    const resolveLinks = jest.fn().mockResolvedValue([
      { href: '/backend/customers/person-1', label: 'View', kind: 'primary' as const },
    ])
    const config = createConfig({ resolveLinks })

    const enrich = createPresenterEnricher(
      createKyselyMock([{ entity_type: 'customers:person', entity_id: 'person-1', doc }]),
      new Map([[config.entityId, config]]),
    )

    const [enriched] = await enrich([
      createResult({
        presenter: { title: 'Ada Lovelace' },
        links: [],
      }),
    ], 'tenant-1', 'org-1')

    expect(resolveLinks).toHaveBeenCalled()
    expect(enriched.links).toEqual([{ href: '/backend/customers/person-1', label: 'View', kind: 'primary' }])
  })

  it('re-renders a result that already has a stored presenter when the entity has a config', async () => {
    const doc = { id: 'rec-1', display_name: 'Ada' }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)

    const formatResult = jest.fn(async () => ({ title: 'Fresh Title', badge: 'Fresh' }))
    const config = createConfig({
      entityId: 'customers:customer_person_profile' as EntityId,
      enabled: true,
      formatResult,
    })
    const entityConfigMap = new Map<EntityId, SearchEntityConfig>([[config.entityId, config]])
    const db = createKyselyMock([
      { entity_type: 'customers:customer_person_profile', entity_id: 'rec-1', doc },
    ])

    const enrich = createPresenterEnricher(db, entityConfigMap)
    const results: SearchResult[] = [{
      entityId: 'customers:customer_person_profile' as EntityId,
      recordId: 'rec-1',
      score: 1,
      source: 'fulltext',
      presenter: { title: 'Stale English Title' },
      url: '/x',
    }]

    const [enriched] = await enrich(results, 'tenant-1', null)

    expect(formatResult).toHaveBeenCalledTimes(1)
    expect(enriched.presenter?.title).toBe('Fresh Title')
  })

  it('keeps the stored presenter when the entity has no config', async () => {
    const db = createKyselyMock([])
    const enrich = createPresenterEnricher(db, new Map(), undefined)
    const results: SearchResult[] = [{
      entityId: 'unknown:thing' as EntityId,
      recordId: 'rec-9',
      score: 1,
      source: 'fulltext',
      presenter: { title: 'Stored' },
      url: '/y',
    }]

    const [enriched] = await enrich(results, 'tenant-1', null)
    expect(enriched.presenter?.title).toBe('Stored')
  })

  it('does not fall back to the stored presenter under a field projection when no doc is indexed', async () => {
    const db = createKyselyMock([])
    const enrich = createPresenterEnricher(db, new Map(), undefined)
    const projectDocs = jest.fn(async (_entityId: EntityId, docs: Record<string, unknown>[]) => docs)
    const results: SearchResult[] = [{
      entityId: 'unknown:thing' as EntityId,
      recordId: 'rec-9',
      score: 1,
      source: 'fulltext',
      presenter: { title: 'Stored', subtitle: 'secret@example.com' },
      url: '/y',
    }]

    const [enriched] = await enrich(results, 'tenant-1', null, { projectDocs })
    expect(enriched.presenter).toBeUndefined()
    expect(enriched.url).toBe('/y')
  })

  it('renders an unconfigured stored presenter from the projected doc under a field projection', async () => {
    const doc = { id: 'rec-9', display_name: 'Ada', email: 'secret@example.com' }
    mockedDecryptIndexDocForSearch.mockResolvedValue(doc)
    const db = createKyselyMock([{ entity_type: 'unknown:thing', entity_id: 'rec-9', doc }])
    const enrich = createPresenterEnricher(db, new Map(), undefined)
    const projectDocs = jest.fn(async (_entityId: EntityId, docs: Record<string, unknown>[]) =>
      docs.map(({ email: _email, ...rest }) => rest))
    const results: SearchResult[] = [{
      entityId: 'unknown:thing' as EntityId,
      recordId: 'rec-9',
      score: 1,
      source: 'fulltext',
      presenter: { title: 'Stored', subtitle: 'secret@example.com' },
      url: '/y',
    }]

    const [enriched] = await enrich(results, 'tenant-1', null, { projectDocs })
    expect(projectDocs).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(enriched.presenter ?? null)).not.toContain('secret@example.com')
  })

  it('merges person and company profile hits into their matching customer entities', async () => {
    mockedDecryptIndexDocForSearch.mockImplementation(async (_entityId, doc) => doc)

    const rows: IndexRow[] = [
      {
        entity_type: 'customers:customer_entity',
        entity_id: 'person-entity',
        doc: { id: 'person-entity', display_name: 'Ada Lovelace', kind: 'person' },
      },
      {
        entity_type: 'customers:customer_person_profile',
        entity_id: 'person-profile',
        doc: { id: 'person-profile', entity_id: 'person-entity', display_name: 'Ada Lovelace' },
      },
      {
        entity_type: 'customers:customer_entity',
        entity_id: 'company-entity',
        doc: { id: 'company-entity', display_name: 'Analytical Engines', kind: 'company' },
      },
      {
        entity_type: 'customers:customer_company_profile',
        entity_id: 'company-profile',
        doc: { id: 'company-profile', entity_id: 'company-entity', display_name: 'Analytical Engines' },
      },
    ]
    const personConfig = createConfig({
      entityId: 'customers:customer_person_profile' as EntityId,
      formatResult: async (context) => ({ title: String(context.record.display_name) }),
      resolveUrl: async (context) => `/backend/customers/people-v2/${String(context.record.entity_id)}`,
    })
    const companyConfig = createConfig({
      entityId: 'customers:customer_company_profile' as EntityId,
      formatResult: async (context) => ({ title: String(context.record.display_name) }),
      resolveUrl: async (context) => `/backend/customers/companies-v2/${String(context.record.entity_id)}`,
    })
    const enrich = createPresenterEnricher(
      createKyselyMock(rows),
      new Map([
        [personConfig.entityId, personConfig],
        [companyConfig.entityId, companyConfig],
      ]),
    )

    const enriched = await enrich([
      createResult({
        entityId: 'customers:customer_entity' as EntityId,
        recordId: 'person-entity',
        presenter: undefined,
        score: 0.9,
      }),
      createResult({
        entityId: 'customers:customer_person_profile' as EntityId,
        recordId: 'person-profile',
        presenter: undefined,
        score: 0.8,
      }),
      createResult({
        entityId: 'customers:customer_entity' as EntityId,
        recordId: 'company-entity',
        presenter: undefined,
        score: 0.7,
      }),
      createResult({
        entityId: 'customers:customer_company_profile' as EntityId,
        recordId: 'company-profile',
        presenter: undefined,
        score: 0.6,
      }),
    ], 'tenant-1', null)

    expect(enriched).toEqual([
      expect.objectContaining({
        entityId: 'customers:customer_entity',
        recordId: 'person-entity',
        presenter: { title: 'Ada Lovelace' },
        url: '/backend/customers/people-v2/person-entity',
      }),
      expect.objectContaining({
        entityId: 'customers:customer_entity',
        recordId: 'company-entity',
        presenter: { title: 'Analytical Engines' },
        url: '/backend/customers/companies-v2/company-entity',
      }),
    ])
  })

  it('re-sorts merged results when linked profiles outrank their customer entities', async () => {
    mockedDecryptIndexDocForSearch.mockImplementation(async (_entityId, doc) => doc)

    const rows: IndexRow[] = [
      {
        entity_type: 'customers:customer_entity',
        entity_id: 'person-entity',
        doc: { id: 'person-entity', display_name: 'Ada Lovelace', kind: 'person' },
      },
      {
        entity_type: 'customers:customer_person_profile',
        entity_id: 'person-profile',
        doc: { id: 'person-profile', entity_id: 'person-entity', display_name: 'Ada Lovelace' },
      },
      {
        entity_type: 'customers:customer_entity',
        entity_id: 'company-entity',
        doc: { id: 'company-entity', display_name: 'Analytical Engines', kind: 'company' },
      },
      {
        entity_type: 'customers:customer_company_profile',
        entity_id: 'company-profile',
        doc: { id: 'company-profile', entity_id: 'company-entity', display_name: 'Analytical Engines' },
      },
    ]
    const personConfig = createConfig({
      entityId: 'customers:customer_person_profile' as EntityId,
      formatResult: async (context) => ({ title: String(context.record.display_name) }),
      resolveUrl: async (context) => `/backend/customers/people-v2/${String(context.record.entity_id)}`,
    })
    const companyConfig = createConfig({
      entityId: 'customers:customer_company_profile' as EntityId,
      formatResult: async (context) => ({ title: String(context.record.display_name) }),
      resolveUrl: async (context) => `/backend/customers/companies-v2/${String(context.record.entity_id)}`,
    })
    const enrich = createPresenterEnricher(
      createKyselyMock(rows),
      new Map([
        [personConfig.entityId, personConfig],
        [companyConfig.entityId, companyConfig],
      ]),
    )

    const enriched = await enrich([
      createResult({
        entityId: 'customers:customer_person_profile' as EntityId,
        recordId: 'person-profile',
        organizationId: 'org-1',
        presenter: undefined,
        score: 0.95,
        source: 'fulltext',
      }),
      createResult({
        entityId: 'customers:customer_company_profile' as EntityId,
        recordId: 'company-profile',
        organizationId: 'org-1',
        presenter: undefined,
        score: 0.85,
        source: 'fulltext',
      }),
      createResult({
        entityId: 'orders:order' as EntityId,
        recordId: 'order-1',
        organizationId: 'org-1',
        presenter: { title: 'Order 1' },
        url: '/backend/sales/orders/order-1',
        score: 0.5,
      }),
      createResult({
        entityId: 'customers:customer_entity' as EntityId,
        recordId: 'person-entity',
        organizationId: 'org-1',
        presenter: undefined,
        score: 0.2,
      }),
      createResult({
        entityId: 'customers:customer_entity' as EntityId,
        recordId: 'company-entity',
        organizationId: 'org-1',
        presenter: undefined,
        score: 0.1,
      }),
    ], 'tenant-1', 'org-1')

    expect(enriched).toEqual([
      expect.objectContaining({
        entityId: 'customers:customer_entity',
        recordId: 'person-entity',
        score: 0.95,
        url: '/backend/customers/people-v2/person-entity',
      }),
      expect.objectContaining({
        entityId: 'customers:customer_entity',
        recordId: 'company-entity',
        score: 0.85,
        url: '/backend/customers/companies-v2/company-entity',
      }),
      expect.objectContaining({
        entityId: 'orders:order',
        recordId: 'order-1',
        score: 0.5,
      }),
    ])
  })

  it('keeps linked content hits when their navigation includes a page anchor', async () => {
    mockedDecryptIndexDocForSearch.mockImplementation(async (_entityId, doc) => doc)

    const entityId = 'person-entity'
    const rows: IndexRow[] = [
      {
        entity_type: 'customers:customer_entity',
        entity_id: entityId,
        doc: { id: entityId, display_name: 'Ada Lovelace' },
      },
      {
        entity_type: 'customers:customer_comment',
        entity_id: 'comment-1',
        doc: { id: 'comment-1', body: 'Ada Lovelace', entity_id: entityId },
      },
    ]
    const commentConfig = createConfig({
      entityId: 'customers:customer_comment' as EntityId,
      formatResult: async () => ({ title: 'Ada Lovelace' }),
      resolveUrl: async () => `/backend/customers/people-v2/${entityId}#notes`,
    })
    const enrich = createPresenterEnricher(
      createKyselyMock(rows),
      new Map([[commentConfig.entityId, commentConfig]]),
    )

    const enriched = await enrich([
      createResult({
        entityId: 'customers:customer_entity' as EntityId,
        recordId: entityId,
        presenter: undefined,
      }),
      createResult({
        entityId: 'customers:customer_comment' as EntityId,
        recordId: 'comment-1',
        presenter: undefined,
      }),
    ], 'tenant-1', null)

    expect(enriched).toHaveLength(2)
    expect(enriched[1]?.url).toBe(`/backend/customers/people-v2/${entityId}#notes`)
  })
})

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  buildQueryIndexSearchScopePredicate: () => jest.requireActual('kysely').sql`true`,
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: async () => ({
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: jest.requireActual('@open-mercato/core/modules/query_index/lib/tenant-global').listTenantGlobalEntityTypes(),
  }),
}))
