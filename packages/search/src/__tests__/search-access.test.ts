import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import type {
  PresenterEnricherContext,
  SearchAccessRestriction,
  SearchOptions,
  SearchResult,
  SearchStrategy,
} from '@open-mercato/shared/modules/search'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import type { RowAccessDecision } from '@open-mercato/shared/lib/access/types'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { buildSearchAccessPredicate } from '../lib/access-restrictions'
import { SearchService } from '../service'
import { TokenSearchStrategy } from '../strategies/token.strategy'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { createPgVectorDriver, type PgPool } from '../vector/drivers/pgvector'
import type { FullTextSearchDriver } from '../fulltext/types'

const PRODUCT = 'catalog:catalog_product'
const PERSON = 'customers:customer_person_profile'
const TERMS: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'eq', column: 'owner_user_id', value: 'user-1' }],
  fingerprint: 'fp-owner',
}
const RESTRICTION: SearchAccessRestriction = {
  kind: 'terms',
  entityId: PRODUCT,
  table: 'catalog_products',
  terms: TERMS.kind === 'terms' ? TERMS.terms : [],
  fingerprint: 'fp-owner',
}

function createCompileDb(captured: CompiledQuery[] = []): Kysely<Record<string, never>> {
  return new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      captured.push(event.query)
    },
  })
}

function hit(entityId: string, source: string, recordId = `${source}-${entityId}`): SearchResult {
  return { entityId, recordId, score: 1, source }
}

function fakeStrategy(
  id: string,
  search: jest.Mock<Promise<SearchResult[]>, [string, SearchOptions]>,
  supportsAccessTerms?: boolean,
): SearchStrategy {
  return {
    id,
    name: id,
    priority: 1,
    supportsAccessTerms,
    isAvailable: async () => true,
    ensureReady: async () => {},
    search,
    index: async () => {},
    delete: async () => {},
  }
}

function createService(options: {
  decisions?: Record<string, RowAccessDecision>
  fieldLevels?: Record<string, Record<string, 'hidden' | 'masked'>>
  withHooks?: boolean
  presenterEnricher?: jest.Mock
}) {
  const fixture = createRecordAccessFixture({ decisions: options.decisions, fieldLevels: options.fieldLevels })
  const capableSearch = jest.fn(async (_query: string, _options: SearchOptions) => [hit(PRODUCT, 'tokens'), hit(PERSON, 'tokens')])
  const plainSearch = jest.fn(async (_query: string, _options: SearchOptions) => [hit(PRODUCT, 'fulltext'), hit(PERSON, 'fulltext')])
  const service = new SearchService({
    strategies: [fakeStrategy('tokens', capableSearch, true), fakeStrategy('fulltext', plainSearch)],
    defaultStrategies: ['tokens', 'fulltext'],
    presenterEnricher: options.presenterEnricher,
    ...(options.withHooks === false
      ? {}
      : {
          resolveAccessHooks: () => ({ queryHook: fixture.queryHook, fieldHook: fixture.fieldHook }),
          resolveEntityTable: (entityId: string) => (entityId === PRODUCT ? 'catalog_products' : null),
          resolveSearchableEntityTypes: () => [PRODUCT, PERSON],
        }),
  })
  return { service, fixture, capableSearch, plainSearch }
}

const viewerAuth: NonNullable<AuthContext> = { sub: 'user-1', userId: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }

describe('search access predicate compilation', () => {
  it('compiles a restricted type to a correlated exists on its base table and a denied type to an exclusion', () => {
    const predicate = buildSearchAccessPredicate(
      [RESTRICTION, { kind: 'deny', entityId: PERSON }],
      { entityTypeRef: 'search_tokens.entity_type', recordIdRef: 'search_tokens.entity_id' },
    )
    const compiled = sql`select ${predicate}`.compile(createCompileDb())
    expect(compiled.sql).toContain('case when "search_tokens"."entity_type" = $1 then exists (select 1 from "catalog_products" as "om_search_access"')
    expect(compiled.sql).toContain('"om_search_access"."id" = ("search_tokens"."entity_id")::uuid')
    expect(compiled.sql).toContain('"om_search_access"."owner_user_id" = $2')
    expect(compiled.sql).toContain('"search_tokens"."entity_type" <> $3')
    expect(compiled.parameters).toEqual([PRODUCT, 'user-1', PERSON])
  })

  it('returns null without restrictions', () => {
    expect(buildSearchAccessPredicate(undefined, { entityTypeRef: 'a.entity_type', recordIdRef: 'a.entity_id' })).toBeNull()
    expect(buildSearchAccessPredicate([], { entityTypeRef: 'a.entity_type', recordIdRef: 'a.entity_id' })).toBeNull()
  })
})

describe('TokenSearchStrategy with access restrictions', () => {
  beforeEach(() => {
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterEach(() => {
    setSearchTokenStorageModeForTests(null)
  })

  it('declares support and ranks under the predicate, so the predicate precedes LIMIT/OFFSET and later pages have no holes', async () => {
    const captured: CompiledQuery[] = []
    const strategy = new TokenSearchStrategy(createCompileDb(captured) as never)
    expect(strategy.supportsAccessTerms).toBe(true)

    await strategy.search('sukienka', {
      tenantId: 'tenant-1',
      entityTypes: [PRODUCT],
      limit: 8,
      offset: 8,
      accessRestrictions: [RESTRICTION],
    })

    const [query] = captured
    const accessAt = query.sql.indexOf('exists (select 1 from "catalog_products" as "om_search_access"')
    expect(accessAt).toBeGreaterThan(query.sql.indexOf('where'))
    expect(accessAt).toBeLessThan(query.sql.indexOf('group by'))
    expect(query.sql.indexOf('limit')).toBeGreaterThan(accessAt)
    expect(query.sql.indexOf('offset')).toBeGreaterThan(accessAt)
    expect(query.parameters).toContain('user-1')
  })

  it('issues the unchanged query without restrictions', async () => {
    const withoutOption: CompiledQuery[] = []
    const withEmpty: CompiledQuery[] = []
    await new TokenSearchStrategy(createCompileDb(withoutOption) as never).search('sukienka', { tenantId: 'tenant-1', entityTypes: [PRODUCT] })
    await new TokenSearchStrategy(createCompileDb(withEmpty) as never).search('sukienka', { tenantId: 'tenant-1', entityTypes: [PRODUCT], accessRestrictions: [] })

    expect(withoutOption[0].sql).not.toContain('om_search_access')
    expect(withEmpty[0].sql).toBe(withoutOption[0].sql)
    expect(withEmpty[0].parameters).toEqual(withoutOption[0].parameters)
  })
})

type QueryCall = { text: string; params?: unknown[] }

function createPool(calls: QueryCall[]): PgPool {
  const run = async (text: string, params?: unknown[]) => {
    calls.push({ text, params })
    if (/pg_available_extensions/.test(text)) return { rows: [{ installed: true, installable: true }] }
    return { rows: [] }
  }
  return {
    connect: async () => ({ query: run as PgPool['query'], release: () => {} }),
    query: run as PgPool['query'],
    end: async () => {},
  }
}

describe('pgvector driver with access restrictions', () => {
  it('declares support and applies the predicate in the similarity query before ORDER BY and LIMIT', async () => {
    const calls: QueryCall[] = []
    const driver = createPgVectorDriver({ pool: createPool(calls), dimension: 3 })
    expect(driver.supportsAccessTerms).toBe(true)

    await driver.query({ vector: [0.1, 0.2, 0.3], limit: 8, filter: { tenantId: 'tenant-1', accessRestrictions: [RESTRICTION] } })

    const similarity = calls.find((call) => call.text.includes('embedding <=> $1::vector AS distance'))
    const text = similarity?.text ?? ''
    const accessAt = text.indexOf('exists (select 1 from "catalog_products" as "om_search_access"')
    expect(accessAt).toBeGreaterThan(0)
    expect(accessAt).toBeLessThan(text.indexOf('ORDER BY'))
    expect(text).toContain('"om_search_access"."id" = ("vector_search"."record_id")::uuid')
    expect(text).toContain('LIMIT $6')
    expect(similarity?.params).toContain('user-1')
  })

  it('keeps the six-parameter query without restrictions', async () => {
    const calls: QueryCall[] = []
    const driver = createPgVectorDriver({ pool: createPool(calls), dimension: 3 })
    await driver.query({ vector: [0.1, 0.2, 0.3], limit: 8, filter: { tenantId: 'tenant-1' } })
    const similarity = calls.find((call) => call.text.includes('embedding <=> $1::vector AS distance'))
    expect(similarity?.text).not.toContain('om_search_access')
    expect(similarity?.params).toHaveLength(6)
  })
})

describe('SearchService record access', () => {
  it('without hooks passes the options through unchanged and returns the same results', async () => {
    const plain = createService({ withHooks: false })
    const unrestricted = createService({ decisions: { [PRODUCT]: { kind: 'unrestricted' } } })
    const options: SearchOptions = { tenantId: 'tenant-1', entityTypes: [PRODUCT, PERSON], viewer: { auth: viewerAuth } }

    const plainResults = await plain.service.search('dress', options)
    const unrestrictedResults = await unrestricted.service.search('dress', options)

    expect(plain.capableSearch.mock.calls[0][1]).toEqual(options)
    expect(plain.plainSearch.mock.calls[0][1]).toEqual(options)
    expect(unrestricted.capableSearch.mock.calls[0][1]).toEqual(options)
    expect(unrestricted.plainSearch.mock.calls[0][1]).toEqual(options)
    expect(unrestrictedResults).toEqual(plainResults)
  })

  it('passes terms to capable strategies and removes the restricted type from the others', async () => {
    const { service, capableSearch, plainSearch } = createService({ decisions: { [PRODUCT]: TERMS } })

    const results = await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PRODUCT, PERSON], viewer: { auth: viewerAuth } })

    expect(capableSearch.mock.calls[0][1].accessRestrictions).toEqual([RESTRICTION])
    expect(capableSearch.mock.calls[0][1].entityTypes).toEqual([PRODUCT, PERSON])
    expect(plainSearch.mock.calls[0][1].entityTypes).toEqual([PERSON])
    expect(plainSearch.mock.calls[0][1].accessRestrictions).toBeUndefined()
    expect(results.filter((result) => result.source === 'fulltext').map((result) => result.entityId)).toEqual([PERSON])
    expect(results.some((result) => result.source === 'tokens' && result.entityId === PRODUCT)).toBe(true)
  })

  it('names the readable types explicitly for unsupported strategies when the request names none', async () => {
    const { service, capableSearch, plainSearch } = createService({ decisions: { [PRODUCT]: TERMS } })

    await service.search('dress', { tenantId: 'tenant-1', viewer: { auth: viewerAuth } })

    expect(capableSearch.mock.calls[0][1].entityTypes).toBeUndefined()
    expect(capableSearch.mock.calls[0][1].accessRestrictions).toEqual([RESTRICTION])
    expect(plainSearch.mock.calls[0][1].entityTypes).toContain(PERSON)
    expect(plainSearch.mock.calls[0][1].entityTypes).not.toContain(PRODUCT)
  })

  it('deny removes the type from every strategy request', async () => {
    const { service, capableSearch, plainSearch } = createService({ decisions: { [PRODUCT]: { kind: 'deny', reason: 'test' } } })

    const results = await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PRODUCT, PERSON], viewer: { auth: viewerAuth } })

    expect(capableSearch.mock.calls[0][1].entityTypes).toEqual([PERSON])
    expect(capableSearch.mock.calls[0][1].accessRestrictions).toEqual([])
    expect(plainSearch.mock.calls[0][1].entityTypes).toEqual([PERSON])
    expect(results.every((result) => result.entityId === PERSON)).toBe(true)
  })

  it('returns nothing when every requested type is denied', async () => {
    const { service, capableSearch, plainSearch } = createService({ decisions: { [PRODUCT]: { kind: 'deny', reason: 'test' } } })

    expect(await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PRODUCT], viewer: { auth: viewerAuth } })).toEqual([])
    expect(capableSearch).not.toHaveBeenCalled()
    expect(plainSearch).not.toHaveBeenCalled()
  })

  it('derives the subject from the viewer and prefers an explicit subject', async () => {
    const derived = createService({ decisions: { [PRODUCT]: TERMS } })
    await derived.service.search('dress', { tenantId: 'tenant-1', entityTypes: [PRODUCT], viewer: { auth: viewerAuth } })
    expect(derived.fixture.decideCalls[0].subject).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: [],
      effectiveOrganizationId: 'org-1',
    })

    const explicit = createService({ decisions: { [PRODUCT]: TERMS } })
    await explicit.service.search('dress', {
      tenantId: 'tenant-1',
      entityTypes: [PRODUCT],
      viewer: { auth: viewerAuth },
      accessSubject: { kind: 'system', tenantId: 'tenant-1', reason: 'storefront' },
    })
    expect(explicit.fixture.decideCalls[0].subject).toEqual({ kind: 'system', tenantId: 'tenant-1', reason: 'storefront' })
  })

  it('fails closed for governed types when the search has no subject', async () => {
    const { service, fixture, capableSearch } = createService({ decisions: { [PRODUCT]: TERMS } })

    await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PRODUCT, PERSON] })

    expect(fixture.decideCalls).toHaveLength(0)
    expect(capableSearch.mock.calls[0][1].entityTypes).toEqual([PERSON])
  })

  it('projects presenter documents through the field hook for the subject', async () => {
    const presenterEnricher = jest.fn(async (results: SearchResult[], _tenantId: string, _organizationId?: string | null, _context?: PresenterEnricherContext) => results)
    const { service } = createService({ fieldLevels: { [PERSON]: { email: 'hidden', phone: 'masked' } }, presenterEnricher })

    await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PERSON], viewer: { auth: viewerAuth } })

    const context = presenterEnricher.mock.calls[0][3]
    expect(context?.projectDocs).toBeDefined()
    const [projected] = await context!.projectDocs!(PERSON, [{ display_name: 'Ada', email: 'ada@example.com', phone: '123' }])
    expect(projected).toEqual({ display_name: 'Ada', phone: '••••' })
  })

  it('returns presenter documents of an entity the field hook does not govern unprojected', async () => {
    const presenterEnricher = jest.fn(async (results: SearchResult[], _tenantId: string, _organizationId?: string | null, _context?: PresenterEnricherContext) => results)
    const { service, fixture } = createService({ fieldLevels: { [PERSON]: { email: 'hidden' } }, presenterEnricher })

    await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PERSON], viewer: { auth: viewerAuth } })

    const context = presenterEnricher.mock.calls[0][3]
    const docs = [{ title: 'Dress', email: 'shop@example.com' }]
    expect(await context!.projectDocs!(PRODUCT, docs)).toBe(docs)
    expect(fixture.projectCalls).toHaveLength(0)
  })

  it('drops the results instead of returning unprojected ones when enrichment fails under a field hook', async () => {
    const presenterEnricher = jest.fn(async () => { throw new Error('projection failed') })
    const { service } = createService({ fieldLevels: { [PERSON]: { email: 'hidden' } }, presenterEnricher })

    const results = await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PERSON], viewer: { auth: viewerAuth } })

    expect(results).toEqual([])
  })

  it('keeps the raw results when enrichment fails without a field hook', async () => {
    const presenterEnricher = jest.fn(async () => { throw new Error('enrichment failed') })
    const { service } = createService({ withHooks: false, presenterEnricher })

    const results = await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PERSON], viewer: { auth: viewerAuth } })

    expect(results.length).toBeGreaterThan(0)
  })

  it('calls the presenter enricher with the legacy arity when no field hook applies', async () => {
    const presenterEnricher = jest.fn(async (results: SearchResult[]) => results)
    const { service } = createService({ withHooks: false, presenterEnricher })

    await service.search('dress', { tenantId: 'tenant-1', entityTypes: [PERSON], viewer: { auth: viewerAuth } })

    expect(presenterEnricher.mock.calls[0]).toHaveLength(3)
  })
})

describe('unsupported strategies', () => {
  it('the fulltext strategy returns nothing when handed restrictions directly', async () => {
    const driverSearch = jest.fn()
    const strategy = new FullTextSearchStrategy({ search: driverSearch } as unknown as FullTextSearchDriver)

    expect(strategy.supportsAccessTerms).toBeUndefined()
    expect(await strategy.search('dress', { tenantId: 'tenant-1', accessRestrictions: [RESTRICTION] })).toEqual([])
    expect(driverSearch).not.toHaveBeenCalled()
  })
})

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  buildQueryIndexSearchScopePredicate: () => jest.requireActual('kysely').sql`true`,
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: async () => ({
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: [],
  }),
}))
