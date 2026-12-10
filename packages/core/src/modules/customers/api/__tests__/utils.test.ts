import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import {
  withScopedPayload,
  findMatchingEntityIdsBySearchTokensAcrossSources,
  findMatchingEntityIdsWithQueryEngine,
  resolveListSearchEntityIds,
} from '../utils'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { ScopedContext } from '@open-mercato/shared/lib/api/scoped'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { clearSearchTokenKeyCache } from '@open-mercato/shared/lib/search/tokenKey'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { makeRuleTree, type AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

const translate = (key: string, fallback?: string) => fallback ?? key

afterAll(() => {
  setSearchTokenStorageModeForTests(null)
})

const postgresCompiler = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function attachSqlExecutor(
  target: Record<string, unknown>,
  onExecute: (compiled: CompiledQuery) => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>,
) {
  return {
    ...target,
    getExecutor() {
      const base = postgresCompiler.getExecutor()
      return {
        ...base,
        compileQuery: (node: unknown) => base.compileQuery(node as any),
        transformQuery: (node: unknown) => base.transformQuery(node as any),
        executeQuery: async (compiled: CompiledQuery) => ({
          rows: await onExecute(compiled),
        }),
      }
    },
  }
}

type FakeDbOptions = {
  customFieldDefs?: Array<Record<string, unknown>>
  unionRows?: Array<{ entity_id: string }>
  onUnionExecute?: (compiled: CompiledQuery) => Promise<Array<{ entity_id: string }> | void> | Array<{ entity_id: string }> | void
}

function createFakeDb(options: FakeDbOptions) {
  setSearchTokenStorageModeForTests('legacy_v1')
  const {
    customFieldDefs = [],
    unionRows = [],
    onUnionExecute,
  } = options
  const executedUnionQueries: CompiledQuery[] = []

  const makeBuilder = () => {
    const state: { table: string | null } = { table: null }
    const builder: Record<string, unknown> = {
      selectFrom(table: string) {
        state.table = table
        return builder
      },
      select() {
        return builder
      },
      where() {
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
        return []
      },
    }
    return builder
  }

  return Object.assign(
    attachSqlExecutor(
      {
        selectFrom(table: string) {
          return makeBuilder().selectFrom(table)
        },
      },
      async (compiled) => {
        executedUnionQueries.push(compiled)
        if (onUnionExecute) {
          const override = await onUnionExecute(compiled)
          if (override) return override
        }
        return unionRows
      },
    ),
    { executedUnionQueries },
  )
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

  it('merges direct and mapped sources in a single UNION ALL SQL query', async () => {
    const db = createFakeDb({
      unionRows: [
        { entity_id: 'person-1' },
        { entity_id: 'person-2' },
        { entity_id: 'person-3' },
      ],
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

    expect(result).toEqual(['person-1', 'person-2', 'person-3'])
    expect(db.executedUnionQueries).toHaveLength(1)
    const compiled = db.executedUnionQueries[0]
    expect(compiled.sql).toContain('union all')
    expect(compiled.sql).toContain('inner join "customer_addresses" as m on "m"."id"::text = st.entity_id')
    expect(compiled.sql).toContain('"m"."person_id"')
    expect(compiled.parameters).toContain('customers:person')
    expect(compiled.parameters).toContain('customers:address')
  })

  it('evaluates multi-word queries across sources with GROUP BY + HAVING count(distinct token_hash)', async () => {
    const db = createFakeDb({
      unionRows: [{ entity_id: 'person-cross-source' }],
    })
    const ctx = createCtxWithDb(db)

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({
      ctx,
      query: 'Discuss pricing',
      sources: [
        { entityType: 'customers:person', fields: ['name'] },
        {
          entityType: 'customers:address',
          fields: ['city'],
          mapToEntityIds: { table: 'customer_addresses', targetColumn: 'person_id' },
        },
      ],
    })

    expect(result).toEqual(['person-cross-source'])
    expect(db.executedUnionQueries).toHaveLength(1)
    const compiled = db.executedUnionQueries[0]
    expect(compiled.sql).toContain('union all')
    expect(compiled.sql).toContain('group by combined.resolved_entity_id')
    expect(compiled.sql).toContain('having count(distinct combined.token_hash) >=')
  })
})

describe('customers api utils - single-SQL join eliminates 65,535-parameter mapping round trip (#11537)', () => {
  it('joins the mapping table directly in SQL without passing entity IDs back from JS', async () => {
    const db = createFakeDb({
      unionRows: [{ entity_id: 'person-1' }],
    })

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
    expect(db.executedUnionQueries).toHaveLength(1)
    const compiled = db.executedUnionQueries[0]
    expect(compiled.sql).toContain('inner join "customer_addresses" as m on "m"."id"::text = st.entity_id')
    expect(compiled.sql).not.toContain('in ($')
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
    const rawDb = {
      selectFrom(table: string) {
        const conditions: Record<string, unknown> = {}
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
          groupBy: () => builder,
          having: () => builder,
          limit: () => builder,
          async execute() {
            return []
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
    const db = attachSqlExecutor(rawDb, (compiled) => {
      const KNOWN_FIELD_NAMES = new Set([
        'display_name',
        'primary_email',
        'primary_phone',
        'first_name',
        'last_name',
        'preferred_name',
        'legal_name',
        'brand_name',
        'search_text',
      ])
      const orgArrayParam = compiled.parameters.find(
        (param): param is string[] =>
          Array.isArray(param) &&
          param.length > 0 &&
          param.every((item) => typeof item === 'string' && !item.includes(':') && !/^[a-f0-9]{16,}$/i.test(item)) &&
          !param.some((item) => KNOWN_FIELD_NAMES.has(item)),
      )
      const hasOrgPredicate =
        compiled.sql.includes('"st"."organization_id"') || compiled.sql.includes('st.organization_id')
      const scopedOrgs = hasOrgPredicate ? (orgArrayParam ?? null) : null
      lookups.push(scopedOrgs ?? undefined)
      if (compiled.sql.includes('join "customer_people"')) {
        mappings.push('customer_people')
      }
      const matchedIds = new Set<string>()
      for (const row of matches) {
        if (scopedOrgs && !scopedOrgs.includes(row.organization_id)) continue
        if ((row.entity_type ?? PERSON) === PROFILE) {
          matchedIds.add('person-from-profile')
        } else {
          matchedIds.add(row.entity_id)
        }
      }
      return Array.from(matchedIds).map((entity_id) => ({ entity_id }))
    })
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
  ])('keeps the text filter when %s', async (_case, query, env) => {
    Object.assign(process.env, env)
    const { ctx } = createScopedCtx({})

    await expect(resolve(ctx, query)).resolves.toBeNull()
  })

  it('returns an empty list even when OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS is enabled (#11862)', async () => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    const { ctx } = createScopedCtx({})

    await expect(resolve(ctx, 'ada')).resolves.toEqual([])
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
  ])('returns an empty list without text fallback for %s (#11862)', async (_case, listQuery, tree) => {
    const { ctx } = createScopedCtx({})

    await expect(resolve(ctx, 'ada', listQuery, tree)).resolves.toEqual([])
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

describe('customers api utils - resolveListSearchEntityIds compact_v2 profile-only state (#11826)', () => {
  const PERSON = 'customers:customer_entity'
  const PROFILE = 'customers:customer_person_profile'
  const TENANT_ID = '00000000-0000-4000-8000-0000000000aa'
  const ORG_ID = '00000000-0000-4000-8000-0000000000bb'
  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearSearchTokenPresenceCache()
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('compact_v2')
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'test-instance-key-v1'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'test-tenant-fallback-key'
    delete process.env.OM_SEARCH_ENABLED
    delete process.env.OM_SEARCH_MIN_LEN
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    setSearchTokenStorageModeForTests('legacy_v1')
    clearSearchTokenPresenceCache()
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
  })

  function createCompactCtx(options: {
    entityTypeDictionary: Array<{ id: number; name: string }>
    presentEntityTypeIds: number[]
  }) {
    const executedSql: Array<{ sql: string; parameters: readonly unknown[] }> = []
    class RecordingDriver extends DummyDriver {
      override async acquireConnection() {
        const baseConnection = await super.acquireConnection()
        return {
          ...baseConnection,
          async executeQuery<R>(compiled: CompiledQuery) {
            executedSql.push({ sql: compiled.sql, parameters: compiled.parameters })
            const sqlLower = compiled.sql.toLowerCase()
            if (sqlLower.includes('set_config') || sqlLower.includes('current_setting')) {
              return { rows: [{ previous: 'on' }] as R[] }
            }
            if (sqlLower.includes('custom_field_defs')) {
              return { rows: [] as R[] }
            }
            if (sqlLower.includes('search_token_entity_types')) {
              const requestedNames = compiled.parameters.filter((param): param is string => typeof param === 'string')
              return {
                rows: options.entityTypeDictionary.filter((entry) => requestedNames.includes(entry.name)) as R[],
              }
            }
            if (sqlLower.includes('search_token_fields')) {
              return {
                rows: [
                  { id: 101, name: 'display_name' },
                  { id: 102, name: 'job_title' },
                ] as R[],
              }
            }
            if (sqlLower.includes('from "search_tokens"') && sqlLower.includes('limit $')) {
              const entityTypeIdParam = compiled.parameters[0]
              const hasRow = typeof entityTypeIdParam === 'number' && options.presentEntityTypeIds.includes(entityTypeIdParam)
              return { rows: (hasRow ? [{ one: 1 }] : []) as R[] }
            }
            return { rows: [] as R[] }
          },
        }
      }
    }

    const db = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new RecordingDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    const em = { getKysely: () => db }
    const ctx = {
      auth: { tenantId: TENANT_ID },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      container: { resolve: (key: string) => (key === 'em' ? em : undefined) },
    } as unknown as CrudCtx
    return { ctx, executedSql }
  }

  function runResolve(ctx: CrudCtx, query = 'unmatched') {
    return resolveListSearchEntityIds({
      ctx,
      query,
      listEntityType: PERSON,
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

  it('keeps the text filter when only profile tokens exist and customers:customer_entity has no dictionary entry', async () => {
    const { ctx } = createCompactCtx({
      entityTypeDictionary: [{ id: 2, name: PROFILE }],
      presentEntityTypeIds: [2],
    })

    await expect(runResolve(ctx)).resolves.toBeNull()
  })

  it('keeps the text filter when customers:customer_entity is in the dictionary but this tenant only has profile tokens', async () => {
    const { ctx, executedSql } = createCompactCtx({
      entityTypeDictionary: [
        { id: 1, name: PERSON },
        { id: 2, name: PROFILE },
      ],
      presentEntityTypeIds: [2],
    })

    await expect(runResolve(ctx)).resolves.toBeNull()
    expect(
      executedSql.some(
        (entry) =>
          entry.sql.toLowerCase().includes('from "search_tokens"')
          && entry.sql.toLowerCase().includes('limit $')
          && entry.parameters[0] === 1,
      ),
    ).toBe(true)
  })

  it('returns an empty list shortcut once customers:customer_entity tokens exist for the tenant', async () => {
    const { ctx } = createCompactCtx({
      entityTypeDictionary: [
        { id: 1, name: PERSON },
        { id: 2, name: PROFILE },
      ],
      presentEntityTypeIds: [1, 2],
    })

    await expect(runResolve(ctx)).resolves.toEqual([])
  })
})

describe('customers api utils - search organization scope (#9007)', () => {
  type RecordedQuery = { table: string; conditions: Record<string, unknown> }

  function createRecordingDb(unionRows: Array<{ entity_id: string }>) {
    const executedUnionQueries: CompiledQuery[] = []
    const selectQueries: RecordedQuery[] = []
    const rawDb = {
      selectFrom(table: string) {
        const recorded: RecordedQuery = { table, conditions: {} }
        selectQueries.push(recorded)
        const builder: Record<string, unknown> = {
          select: () => builder,
          groupBy: () => builder,
          having: () => builder,
          where(column: unknown, _op?: unknown, value?: unknown) {
            if (typeof column === 'string') recorded.conditions[column] = value
            return builder
          },
          async execute() {
            return table === 'search_tokens' ? unionRows : []
          },
        }
        return builder
      },
    }
    const db = attachSqlExecutor(rawDb, (compiled) => {
      executedUnionQueries.push(compiled)
      return unionRows
    })
    return { db, executedUnionQueries, selectQueries }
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
    const { db, executedUnionQueries } = createRecordingDb([
      { entity_id: 'record-in-child' },
      { entity_id: 'person-in-child' },
    ])
    const ctx = createScopedCtx(db, {
      selectedOrganizationId: 'org-parent',
      organizationIds: ['org-parent', 'org-child'],
    })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: personSources })

    expect(new Set(result as string[])).toEqual(new Set(['record-in-child', 'person-in-child']))
    expect(executedUnionQueries).toHaveLength(1)
    const compiled = executedUnionQueries[0]
    expect(compiled.sql).toContain('"st"."organization_id" = any(')
    expect(compiled.sql).toContain('"m"."organization_id" = any(')
    const orgParams = compiled.parameters.filter(
      (param) => Array.isArray(param) && param.length === 2 && param[0] === 'org-parent' && param[1] === 'org-child',
    )
    expect(orgParams.length).toBeGreaterThanOrEqual(3)
  })

  it('falls back to the selected organization when no organization list is resolved', async () => {
    const { db, selectQueries } = createRecordingDb([{ entity_id: 'record-1' }])
    const ctx = createScopedCtx(db, { selectedOrganizationId: 'org-1', organizationIds: null })

    await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: [personSources[0]] })

    const tokenQuery = selectQueries.find((query) => query.table === 'search_tokens')
    expect(tokenQuery?.conditions.organization_id).toEqual(['org-1'])
  })

  it('leaves organization unrestricted only for an unrestricted ("All organizations") scope', async () => {
    const { db, selectQueries } = createRecordingDb([{ entity_id: 'record-1' }])
    const ctx = createScopedCtx(db, { selectedOrganizationId: null, organizationIds: null })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: [personSources[0]] })

    expect(result).toEqual(['record-1'])
    const tokenQuery = selectQueries.find((query) => query.table === 'search_tokens')
    expect(tokenQuery).toBeDefined()
    expect(tokenQuery?.conditions).not.toHaveProperty('organization_id')
  })

  it('matches nothing for an explicitly empty organization scope instead of searching tenant-wide', async () => {
    const { db, executedUnionQueries, selectQueries } = createRecordingDb([
      { entity_id: 'record-elsewhere' },
      { entity_id: 'person-elsewhere' },
    ])
    const ctx = createScopedCtx(db, { selectedOrganizationId: null, organizationIds: [] })

    const result = await findMatchingEntityIdsBySearchTokensAcrossSources({ ctx, query: 'alpha', sources: personSources })

    expect(result).toEqual([])
    expect(executedUnionQueries).toHaveLength(0)
    expect(selectQueries.some((query) => query.table === 'search_tokens')).toBe(false)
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

  it('passes the route access subject to the query engine when a record access hook is registered', async () => {
    const seen: Array<unknown> = []
    const qe = {
      async query(_entity: string, opts: { accessSubject?: unknown }) {
        seen.push(opts.accessSubject)
        return { items: [{ id: 'id-1' }], total: 1 }
      },
    }
    const queryHook = { governs: () => true, decide: async () => ({ kind: 'unrestricted' }) }
    const registrations: Record<string, unknown> = { queryEngine: qe, accessScopeQueryHook: queryHook }
    const ctx = {
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      container: {
        resolve: (key: string) => registrations[key],
        hasRegistration: (key: string) => key in registrations,
      },
    } as unknown as CrudCtx

    await findMatchingEntityIdsWithQueryEngine({ ctx, entityId: 'customers:customer_deal' as never, filters: {} })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ kind: 'principal', userId: 'user-1', tenantId: 'tenant-1', effectiveOrganizationId: 'org-1' })
  })
})
