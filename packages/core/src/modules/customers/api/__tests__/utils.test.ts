import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type RawBuilder } from 'kysely'
import {
  withScopedPayload,
  findMatchingEntityIdsBySearchTokensAcrossSources,
  findMatchingEntityIdsWithQueryEngine,
  resolveListSearchEntityIds,
} from '../utils'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { ScopedContext } from '@open-mercato/shared/lib/api/scoped'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { makeRuleTree, type AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

const translate = (key: string, fallback?: string) => fallback ?? key

type FakeDbOptions = {
  customFieldDefs?: Array<Record<string, unknown>>
  searchTokenRowsByEntity?: Record<string, Array<{ entity_id: string }>>
  mapRowsByTable?: Record<string, Array<Record<string, unknown>>>
  onSearchTokenExecute?: () => Promise<void> | void
}

function createFakeDb(options: FakeDbOptions) {
  const {
    customFieldDefs = [],
    searchTokenRowsByEntity = {},
    mapRowsByTable = {},
    onSearchTokenExecute,
  } = options

  const makeBuilder = () => {
    const state: { table: string | null; conditions: Record<string, unknown> } = {
      table: null,
      conditions: {},
    }
    const builder: Record<string, unknown> = {
      selectFrom(table: string) {
        state.table = table
        return builder
      },
      select() {
        return builder
      },
      where(column: unknown, _op?: unknown, value?: unknown) {
        if (typeof column === 'string') state.conditions[column] = value
        return builder
      },
      groupBy() {
        return builder
      },
      having() {
        return builder
      },
      async execute() {
        if (state.table === 'custom_field_defs') return customFieldDefs
        if (state.table === 'search_tokens') {
          if (onSearchTokenExecute) await onSearchTokenExecute()
          const entityType = state.conditions['entity_type']
          return typeof entityType === 'string' ? searchTokenRowsByEntity[entityType] ?? [] : []
        }
        return mapRowsByTable[state.table ?? ''] ?? []
      },
    }
    return builder
  }

  return {
    selectFrom(table: string) {
      return makeBuilder().selectFrom(table)
    },
  }
}

function createCtxWithDb(db: unknown) {
  const em = { getKysely: () => db }
  return {
    auth: { tenantId: 'tenant-1' },
    selectedOrganizationId: 'org-1',
    container: { resolve: (key: string) => (key === 'em' ? em : undefined) },
  } as any
}

describe('customers api utils - withScopedPayload', () => {
  it('throws when tenant context cannot be resolved', () => {
    const ctx = { auth: { tenantId: null, orgId: null }, selectedOrganizationId: null }
    expect(() => withScopedPayload(null, ctx as any, translate)).toThrow(CrudHttpError)
    try {
      withScopedPayload(null, ctx as any, translate)
    } catch (error) {
      expect(error).toBeInstanceOf(CrudHttpError)
      expect((error as CrudHttpError).status).toBe(400)
    }
  })

  it('resolves tenant and organization from context when missing in payload', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'auth-org' },
      selectedOrganizationId: 'selected-org',
    }
    const scoped = withScopedPayload({ name: 'Ada' }, ctx as any, translate)
    expect(scoped).toMatchObject({
      name: 'Ada',
      tenantId: 'tenant-1',
      organizationId: 'selected-org',
    })
  })

  it('prefers an authorized payload organizationId when provided', () => {
    const ctx: ScopedContext = {
      auth: { sub: 'actor-1', tenantId: 'tenant-1', orgId: 'auth-org' },
      container: {} as ScopedContext['container'],
      selectedOrganizationId: 'selected-org',
      organizationIds: ['selected-org'],
      organizationScope: {
        tenantId: 'tenant-1',
        selectedId: 'selected-org',
        allowedIds: ['selected-org', 'payload-org'],
        filterIds: ['selected-org'],
      },
    }
    const scoped = withScopedPayload(
      { organizationId: 'payload-org' },
      ctx,
      translate
    )
    expect(scoped.organizationId).toBe('payload-org')
  })

  it('allows missing organization when explicitly disabled', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: null,
    }
    const scoped = withScopedPayload(
      { name: 'Grace' },
      ctx as any,
      translate,
      { requireOrganization: false }
    )
    expect(scoped).toMatchObject({
      name: 'Grace',
      tenantId: 'tenant-1',
    })
    expect(scoped).not.toHaveProperty('organizationId')
  })
})

describe('customers api utils - findMatchingEntityIdsBySearchTokensAcrossSources', () => {
  it('returns null for a blank query', async () => {
    const ctx = createCtxWithDb(createFakeDb({}))
    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({
      ctx,
      sources: [{ entityType: 'customers:person', fields: ['name'] }],
      query: '   ',
    })
    expect(result).toBeNull()
  })

  it('unions matched ids across sources and applies id mapping', async () => {
    const db = createFakeDb({
      searchTokenRowsByEntity: {
        'customers:person': [{ entity_id: 'person-1' }, { entity_id: 'person-2' }],
        'customers:address': [{ entity_id: 'address-9' }],
      },
      mapRowsByTable: {
        customer_addresses: [{ person_id: 'person-2' }, { person_id: 'person-3' }],
      },
    })
    const ctx = createCtxWithDb(db)

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({
      ctx,
      query: 'ada',
      sources: [
        { entityType: 'customers:person', fields: ['name'] },
        {
          entityType: 'customers:address',
          fields: ['city'],
          mapToEntityIds: { table: 'customer_addresses', targetColumn: 'person_id' },
        },
      ],
    })

    expect(result).not.toBeNull()
    expect(new Set(result as string[])).toEqual(new Set(['person-1', 'person-2', 'person-3']))
  })

  it('resolves token sources concurrently rather than sequentially', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const onSearchTokenExecute = () =>
      new Promise<void>((resolve) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        setTimeout(() => {
          inFlight -= 1
          resolve()
        }, 0)
      })

    const db = createFakeDb({
      searchTokenRowsByEntity: {
        'customers:person': [{ entity_id: 'person-1' }],
        'customers:address': [{ entity_id: 'address-1' }],
      },
      mapRowsByTable: { customer_addresses: [{ person_id: 'person-9' }] },
      onSearchTokenExecute,
    })
    const ctx = createCtxWithDb(db)

    await findMatchingEntityIdsBySearchTokensAcrossSources({
      ctx,
      query: 'ada',
      sources: [
        { entityType: 'customers:person', fields: ['name'] },
        {
          entityType: 'customers:address',
          fields: ['city'],
          mapToEntityIds: { table: 'customer_addresses', targetColumn: 'person_id' },
        },
      ],
    })

    expect(maxInFlight).toBe(2)
  })
})

describe('customers api utils - mapping a very large token match (#11537)', () => {
  it('passes more than 65,535 ids to the mapping query as a single array predicate', async () => {
    const personIds = Array.from({ length: 70_000 }, (_, index) => `profile-${index}`)
    const fakeDb = createFakeDb({
      searchTokenRowsByEntity: { 'customers:address': personIds.map((id) => ({ entity_id: id })) },
      mapRowsByTable: { customer_addresses: [{ person_id: 'person-1' }] },
    })
    const mappingWhereCalls: unknown[][] = []
    const db = {
      selectFrom(table: string) {
        const builder = fakeDb.selectFrom(table) as any
        if (table === 'customer_addresses') {
          const where = builder.where
          builder.where = (...args: unknown[]) => {
            mappingWhereCalls.push(args)
            return where(...args)
          }
        }
        return builder
      },
    }

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({
      ctx: createCtxWithDb(db),
      query: 'lin',
      sources: [
        {
          entityType: 'customers:address',
          fields: ['city'],
          mapToEntityIds: { table: 'customer_addresses', targetColumn: 'person_id' },
        },
      ],
    })

    expect(result).toEqual(['person-1'])
    expect(mappingWhereCalls[0]).toHaveLength(1)
    const compiler = new Kysely<any>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const mappingPredicate = (mappingWhereCalls[0][0] as RawBuilder<boolean>).compile(compiler)
    expect(mappingPredicate.sql).toBe('"id" = any($1)')
    expect(mappingPredicate.parameters).toEqual([personIds])
    expect(mappingWhereCalls.some(([column, operator]) => column === 'id' && operator === 'in')).toBe(false)
  })
})

describe('customers api utils - resolveListSearchEntityIds', () => {
  const PERSON = 'customers:customer_entity'
  const PROFILE = 'customers:customer_person_profile'

  type TokenRow = { entity_id: string; organization_id: string; entity_type?: string }
  type IndexedScope = { organizationId: string; entityType?: string; tenantId?: string }

  function createScopedCtx(options: {
    matches?: TokenRow[]
    indexed?: IndexedScope[]
    selectedOrganizationId?: string | null
    organizationIds?: string[] | null
    probeError?: Error
  }) {
    const {
      matches = [],
      indexed = [{ organizationId: 'parent' }],
      selectedOrganizationId = 'parent',
      organizationIds = ['parent'],
      probeError,
    } = options
    const lookups: Array<unknown> = []
    const mappings: string[] = []
    const db = {
      selectFrom(table: string) {
        const conditions: Record<string, unknown> = {}
        let isLookup = false
        const matchesOrganization = (organizationId: string) => {
          const wanted = conditions.organization_id
          if (wanted === undefined) return true
          return Array.isArray(wanted) ? wanted.includes(organizationId) : wanted === organizationId
        }
        const builder = {
          select: () => builder,
          where(column: unknown, _operator?: unknown, value?: unknown) {
            if (typeof column === 'string') conditions[column.replace('search_tokens.', '')] = value
            return builder
          },
          groupBy() {
            isLookup = true
            return builder
          },
          having: () => builder,
          limit: () => builder,
          async execute() {
            if (table === 'customer_people') {
              mappings.push(table)
              return [{ entity_id: 'person-from-profile' }]
            }
            if (table !== 'search_tokens' || !isLookup) return []
            if (conditions.entity_type === PERSON) lookups.push(conditions.organization_id)
            return matches.filter(
              (row) => (row.entity_type ?? PERSON) === conditions.entity_type && matchesOrganization(row.organization_id),
            )
          },
          async executeTakeFirst() {
            if (probeError) throw probeError
            const found = indexed.some(
              (row) =>
                (row.entityType ?? PERSON) === conditions.entity_type &&
                (row.tenantId ?? 'tenant-1') === conditions.tenant_id &&
                matchesOrganization(row.organizationId),
            )
            return found ? { one: 1 } : undefined
          },
        }
        return builder
      },
    }
    const ctx = {
      auth: { tenantId: 'tenant-1' },
      selectedOrganizationId,
      organizationIds,
      container: { resolve: (key: string) => (key === 'em' ? { getKysely: () => db } : undefined) },
    } as any
    return { ctx, lookups, mappings }
  }

  function resolve(
    ctx: any,
    query = 'ada',
    listQuery: Record<string, unknown> = {},
    advancedFilterTree: AdvancedFilterTree | null = null,
  ) {
    return resolveListSearchEntityIds({
      ctx,
      query,
      listEntityType: PERSON,
      listQuery,
      advancedFilterTree,
      sources: [
        { entityType: PERSON, fields: ['display_name'] },
        {
          entityType: PROFILE,
          fields: ['job_title'],
          mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
        },
      ],
    })
  }

  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearSearchTokenPresenceCache()
    delete process.env.OM_SEARCH_ENABLED
    delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
    delete process.env.OM_SEARCH_MIN_LEN
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('returns the matched ids', async () => {
    const { ctx } = createScopedCtx({ matches: [{ entity_id: 'person-1', organization_id: 'parent' }] })

    await expect(resolve(ctx)).resolves.toEqual(['person-1'])
  })

  it('returns an empty list when indexed records do not match, with a single lookup', async () => {
    const { ctx, lookups } = createScopedCtx({})

    await expect(resolve(ctx)).resolves.toEqual([])
    expect(lookups).toEqual([['parent']])
  })

  it.each([
    ['the query is blank', '   ', {}],
    ['no fragment is long enough to tokenize', 'a', {}],
    ['search is disabled', 'ada', { OM_SEARCH_ENABLED: 'false' }],
    ['ILIKE is enabled for non-encrypted fields', 'ada', { OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS: 'true' }],
  ])('keeps the text filter when %s', async (_case, query, env) => {
    Object.assign(process.env, env)
    const { ctx } = createScopedCtx({})

    await expect(resolve(ctx, query)).resolves.toBeNull()
  })

  it.each([
    ['a custom field sort', { sortField: 'cf_priority' }, null],
    ['a custom field sort selector', { sort: 'cf:priority' }, null],
    ['a custom field filter', { cf_priority: '3' }, null],
    [
      'an advanced custom field rule',
      {},
      makeRuleTree({ field: 'cf_priority', operator: 'equals', value: '3' }),
    ],
    [
      'a localized advanced field rule',
      {},
      makeRuleTree({ field: 'l10n:pl:display_name', operator: 'equals', value: 'Ada' }),
    ],
    [
      'a custom field rule nested beside a base field rule',
      {},
      {
        root: {
          id: 'root',
          type: 'group',
          combinator: 'or',
          children: [
            { id: 'base', type: 'rule', field: 'status', operator: 'equals', value: 'active' },
            { id: 'custom', type: 'rule', field: 'cf:priority', operator: 'equals', value: '3' },
          ],
        },
      } as AdvancedFilterTree,
    ],
  ])('keeps the text filter for %s', async (_case, listQuery, tree) => {
    const { ctx } = createScopedCtx({})

    await expect(resolve(ctx, 'ada', listQuery, tree)).resolves.toBeNull()
  })

  it('stays empty for a base field sort and advanced rule', async () => {
    const { ctx } = createScopedCtx({})
    const tree = makeRuleTree({ field: 'status', operator: 'equals', value: 'active' })

    await expect(resolve(ctx, 'ada', { sortField: 'name', status: 'active' }, tree)).resolves.toEqual([])
  })

  it.each([
    ['no tokens exist', []],
    ['tokens exist only in an unlisted organization', [{ organizationId: 'elsewhere' }]],
    ['tokens exist only for the profile entity', [{ organizationId: 'parent', entityType: PROFILE }]],
    ['tokens exist only for another tenant', [{ organizationId: 'parent', tenantId: 'tenant-2' }]],
  ])('keeps the text filter when %s', async (_case, indexed) => {
    const { ctx } = createScopedCtx({ indexed })

    await expect(resolve(ctx)).resolves.toBeNull()
  })

  it('keeps the text filter and reports the error when the token probe fails', async () => {
    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const { ctx } = createScopedCtx({ probeError: new Error('probe failed') })

    await expect(resolve(ctx)).resolves.toBeNull()
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customers',
      code: 'customers.search_token_probe_failed',
      attributes: { entityType: PERSON },
    })
    unregister()
  })

  it('accepts tokens held only by a descendant organization', async () => {
    const { ctx } = createScopedCtx({
      organizationIds: ['parent', 'child'],
      indexed: [{ organizationId: 'child' }],
    })

    await expect(resolve(ctx)).resolves.toEqual([])
  })

  it('keeps the text filter when the list covers no organization', async () => {
    const { ctx } = createScopedCtx({ selectedOrganizationId: null, organizationIds: [] })

    await expect(resolve(ctx)).resolves.toBeNull()
  })

  it('returns a match held only by a descendant organization, with a single lookup', async () => {
    const { ctx, lookups } = createScopedCtx({
      matches: [{ entity_id: 'person-child', organization_id: 'child' }],
      organizationIds: ['parent', 'child'],
    })

    await expect(resolve(ctx)).resolves.toEqual(['person-child'])
    expect(lookups).toEqual([['parent', 'child']])
  })

  it('maps a descendant profile match to its person ids', async () => {
    const { ctx, mappings } = createScopedCtx({
      matches: [{ entity_id: 'profile-child', organization_id: 'child', entity_type: PROFILE }],
      organizationIds: ['parent', 'child'],
    })

    await expect(resolve(ctx)).resolves.toEqual(['person-from-profile'])
    expect(mappings).toEqual(['customer_people'])
  })

  it('returns an empty list when no listed organization has a match', async () => {
    const { ctx } = createScopedCtx({
      matches: [{ entity_id: 'person-outside', organization_id: 'sibling' }],
      organizationIds: ['parent', 'child'],
    })

    await expect(resolve(ctx)).resolves.toEqual([])
  })

  it('returns matches across the selected organization and its descendants', async () => {
    const { ctx } = createScopedCtx({
      matches: [
        { entity_id: 'person-parent', organization_id: 'parent' },
        { entity_id: 'person-child', organization_id: 'child' },
      ],
      organizationIds: ['parent', 'child'],
    })

    await expect(resolve(ctx)).resolves.toEqual(['person-parent', 'person-child'])
  })

  it.each([
    ['all organizations', null],
    ['a list of organizations', ['parent', 'child']],
  ])('returns an empty list for %s without a selected organization', async (_case, organizationIds) => {
    const { ctx, lookups } = createScopedCtx({ selectedOrganizationId: null, organizationIds })

    await expect(resolve(ctx)).resolves.toEqual([])
    expect(lookups).toHaveLength(1)
  })
})

describe('customers api utils - search organization scope (#9007)', () => {
  type RecordedQuery = { table: string; conditions: Record<string, unknown> }

  function createRecordingDb(rows: Record<string, Array<Record<string, unknown>>>) {
    const queries: RecordedQuery[] = []
    const db = {
      selectFrom(table: string) {
        const recorded: RecordedQuery = { table, conditions: {} }
        queries.push(recorded)
        const builder: Record<string, unknown> = {
          select: () => builder,
          groupBy: () => builder,
          having: () => builder,
          where(column: unknown, _op?: unknown, value?: unknown) {
            if (typeof column === 'string') recorded.conditions[column] = value
            return builder
          },
          async execute() {
            return rows[table] ?? []
          },
        }
        return builder
      },
    }
    return { db, queries }
  }

  type OrganizationScopeFixture = Pick<CrudCtx, 'selectedOrganizationId' | 'organizationIds'>
  type ScopedCtxFixture = OrganizationScopeFixture & {
    auth: { tenantId: string }
    container: { resolve: (key: string) => unknown }
  }

  function createScopedCtx(db: unknown, scope: OrganizationScopeFixture): CrudCtx {
    const em = { getKysely: () => db }
    const fixture: ScopedCtxFixture = {
      auth: { tenantId: 'tenant-1' },
      ...scope,
      container: { resolve: (key: string) => (key === 'em' ? em : undefined) },
    }
    return fixture as unknown as CrudCtx
  }

  const personSources = [
    { entityType: 'customers:customer_entity', fields: ['display_name'] },
    {
      entityType: 'customers:customer_person_profile',
      fields: ['first_name'],
      mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
    },
  ]

  it('searches the selected organization and its descendants when a parent is selected', async () => {
    const { db, queries } = createRecordingDb({
      search_tokens: [{ entity_id: 'record-in-child' }],
      customer_people: [{ entity_id: 'person-in-child' }],
    })
    const ctx = createScopedCtx(db, {
      selectedOrganizationId: 'org-parent',
      organizationIds: ['org-parent', 'org-child'],
    })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: personSources })

    expect(new Set(result as string[])).toEqual(new Set(['record-in-child', 'person-in-child']))
    const tokenQueries = queries.filter((query) => query.table === 'search_tokens')
    expect(tokenQueries).toHaveLength(2)
    for (const query of tokenQueries) {
      expect(query.conditions.organization_id).toEqual(['org-parent', 'org-child'])
    }
    const mapQuery = queries.find((query) => query.table === 'customer_people')
    expect(mapQuery?.conditions.organization_id).toEqual(['org-parent', 'org-child'])
  })

  it('falls back to the selected organization when no organization list is resolved', async () => {
    const { db, queries } = createRecordingDb({ search_tokens: [{ entity_id: 'record-1' }] })
    const ctx = createScopedCtx(db, { selectedOrganizationId: 'org-1', organizationIds: null })

    await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: [personSources[0]] })

    const tokenQuery = queries.find((query) => query.table === 'search_tokens')
    expect(tokenQuery?.conditions.organization_id).toEqual(['org-1'])
  })

  it('leaves organization unrestricted only for an unrestricted ("All organizations") scope', async () => {
    const { db, queries } = createRecordingDb({ search_tokens: [{ entity_id: 'record-1' }] })
    const ctx = createScopedCtx(db, { selectedOrganizationId: null, organizationIds: null })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: [personSources[0]] })

    expect(result).toEqual(['record-1'])
    const tokenQuery = queries.find((query) => query.table === 'search_tokens')
    expect(tokenQuery).toBeDefined()
    expect(tokenQuery?.conditions).not.toHaveProperty('organization_id')
  })

  it('matches nothing for an explicitly empty organization scope instead of searching tenant-wide', async () => {
    const { db, queries } = createRecordingDb({
      search_tokens: [{ entity_id: 'record-elsewhere' }],
      customer_people: [{ entity_id: 'person-elsewhere' }],
    })
    const ctx = createScopedCtx(db, { selectedOrganizationId: null, organizationIds: [] })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: personSources })

    expect(result).toEqual([])
    expect(queries.some((query) => query.table === 'search_tokens')).toBe(false)
    expect(queries.some((query) => query.table === 'customer_people')).toBe(false)
  })
})

describe('customers api utils - findMatchingEntityIdsWithQueryEngine', () => {
  const PAGE_SIZE = 100

  function makeRows(count: number, offset = 0): Array<{ id: string }> {
    return Array.from({ length: count }, (_, index) => ({ id: `id-${offset + index}` }))
  }

  function createCtxWithQueryEngine(pages: Array<Array<{ id: string }>>, total: number) {
    const calls: number[] = []
    const qe = {
      async query(_entity: string, opts: { page?: { page?: number } }) {
        const page = opts.page?.page ?? 1
        calls.push(page)
        return { items: pages[page - 1] ?? [], total }
      },
    }
    const ctx = {
      auth: { tenantId: 'tenant-1' },
      selectedOrganizationId: 'org-1',
      container: { resolve: (key: string) => (key === 'queryEngine' ? qe : undefined) },
    } as any
    return { ctx, calls }
  }

  it('enumerates every page even when total under-reports the result set', async () => {
    const pages = [makeRows(PAGE_SIZE), makeRows(PAGE_SIZE, PAGE_SIZE), makeRows(10, PAGE_SIZE * 2)]
    const { ctx, calls } = createCtxWithQueryEngine(pages, 5)

    const ids = await findMatchingEntityIdsWithQueryEngine({
      ctx,
      entityId: 'customers:customer_entity' as any,
      filters: {},
    })

    expect(ids).toHaveLength(PAGE_SIZE * 2 + 10)
    expect(calls).toEqual([1, 2, 3])
  })

  it('terminates on a short final page instead of trusting an inflated total', async () => {
    const pages = [makeRows(PAGE_SIZE), makeRows(3, PAGE_SIZE)]
    const { ctx, calls } = createCtxWithQueryEngine(pages, 10_000)

    const ids = await findMatchingEntityIdsWithQueryEngine({
      ctx,
      entityId: 'customers:customer_entity' as any,
      filters: {},
    })

    expect(ids).toHaveLength(PAGE_SIZE + 3)
    expect(calls).toEqual([1, 2])
  })

  it('terminates when pages repeat duplicate ids (previously an infinite loop)', async () => {
    // Old shape looped `while (ids.size < total)`: duplicates keep the Set's size below
    // an inflated total forever, so only an empty page could stop it. Full pages of the
    // same 100 ids now stop at the page ceiling by throwing instead of spinning.
    const repeated = makeRows(PAGE_SIZE)
    const pages = Array.from({ length: 2000 }, () => repeated)
    const { ctx, calls } = createCtxWithQueryEngine(pages, PAGE_SIZE * 2000)

    await expect(
      findMatchingEntityIdsWithQueryEngine({
        ctx,
        entityId: 'customers:customer_entity' as any,
        filters: {},
      }),
    ).rejects.toThrow(/exceeded 1000 pages/)
    expect(calls).toHaveLength(1000)
  })

  it('throws at the page ceiling rather than returning a partial id set', async () => {
    const pages = Array.from({ length: 2000 }, (_, index) => makeRows(PAGE_SIZE, index * PAGE_SIZE))
    const { ctx } = createCtxWithQueryEngine(pages, PAGE_SIZE * 2000)

    await expect(
      findMatchingEntityIdsWithQueryEngine({
        ctx,
        entityId: 'customers:customer_entity' as any,
        filters: {},
      }),
    ).rejects.toThrow(/refusing to return a partial id set/)
  })
})
