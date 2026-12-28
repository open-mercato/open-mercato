import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import {
  buildMultiFieldSearchTokensSubquery,
  findEntityIdsBySearchTokens,
  findEntityIdsBySearchTokensAcrossSources,
  findEntityIdsBySearchTokensCompat,
  supportsMultiFieldSearchTokenSubquery,
} from '../tokenLookup'
import {
  getActiveSearchTokenProvider,
  registerDefaultSearchTokenProviderFactory,
  resetSearchTokenProviderRegistryForTests,
} from '../tokenProvider'
import { resolveSearchConfig } from '../config'
import { hashToken, tokenizeQuery } from '../tokenize'
import { clearSearchTokenDictionaryCache } from '../dictionary'
import { setSearchTokenStorageModeForTests } from '../storageMode'
import { clearSearchTokenKeyCache, deriveSearchTokenKey, hashSearchToken } from '../tokenKey'

type KyselyCall = {
  method: string
  args: unknown[]
}

function createKyselyMock(rows: Array<{ entity_id: unknown }>) {
  const calls: KyselyCall[] = []
  const tableNameRef: { value: string | null } = { value: null }
  const builder: Record<string, unknown> = {}
  const passthrough = (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args })
      return builder
    }
  builder.select = passthrough('select')
  builder.where = passthrough('where')
  builder.groupBy = passthrough('groupBy')
  builder.having = passthrough('having')
  builder.execute = jest.fn(async () => rows)

  const db = {
    selectFrom: (table: string) => {
      tableNameRef.value = table
      return builder
    },
  }
  return { db: db as never, calls, tableNameRef, builder }
}

function compileSql(raw: unknown): string {
  if (raw && typeof raw === 'object' && 'toOperationNode' in raw && typeof raw.toOperationNode === 'function') {
    const node = raw.toOperationNode() as { sqlFragments?: unknown }
    return Array.isArray(node.sqlFragments) ? node.sqlFragments.join(' ? ') : ''
  }
  if (raw && typeof raw === 'object' && 'sql' in raw) return String(raw.sql)
  return String(raw)
}

function havingThreshold(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !('toOperationNode' in raw) || typeof raw.toOperationNode !== 'function') return undefined
  const node = raw.toOperationNode() as { parameters?: Array<{ value?: unknown }> }
  return node.parameters?.[0]?.value
}

function rawWhereFragments(calls: KyselyCall[]): string[] {
  return calls
    .filter((call) => call.method === 'where' && call.args.length === 1)
    .map((call) => compileSql(call.args[0]))
}

describe('findEntityIdsBySearchTokens', () => {
  beforeEach(() => {
    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
  })

  const baseInput = {
    entityType: 'customers:customer_entity',
    query: 'Hello',
  }

  it('skips the lookup for a blank query', async () => {
    const { db, builder } = createKyselyMock([])
    const result = await findEntityIdsBySearchTokens({ ...baseInput, db, query: '   ' })
    expect(result).toEqual({ matched: false, reason: 'empty-query' })
    expect(builder.execute).not.toHaveBeenCalled()
  })

  it('skips the lookup when token search is disabled', async () => {
    const { db, builder } = createKyselyMock([])
    const result = await findEntityIdsBySearchTokens({
      ...baseInput,
      db,
      config: { ...resolveSearchConfig(), enabled: false },
    })
    expect(result).toEqual({ matched: false, reason: 'search-disabled' })
    expect(builder.execute).not.toHaveBeenCalled()
  })

  it('skips the lookup when the query yields no indexable tokens', async () => {
    const { db, builder } = createKyselyMock([])
    const result = await findEntityIdsBySearchTokens({ ...baseInput, db, query: '!' })
    expect(result).toEqual({ matched: false, reason: 'no-tokens' })
    expect(builder.execute).not.toHaveBeenCalled()
  })

  it('requires every query token to be present on the record', async () => {
    const { db, calls } = createKyselyMock([{ entity_id: 'a' }])
    await findEntityIdsBySearchTokens({ ...baseInput, db, query: 'ada lovelace' })

    const expectedHashes = tokenizeQuery('ada lovelace', resolveSearchConfig()).hashes
    const hashFilter = calls.find((call) => call.args[0] === 'token_hash' && call.args[1] === 'in')
    expect(hashFilter?.args[2]).toEqual(expectedHashes)
    expect(expectedHashes).toHaveLength(2)

    const having = calls.find((call) => call.method === 'having')
    expect(compileSql(having?.args[0])).toContain('count(distinct token_hash) >=')
    expect(havingThreshold(having?.args[0])).toBe(2)
  })

  it('looks up only the full-word hash of each query word (#11484)', async () => {
    const config = resolveSearchConfig()
    const { db, calls } = createKyselyMock([{ entity_id: 'a' }])
    await findEntityIdsBySearchTokens({ ...baseInput, db, query: 'Lina', config })

    const hashFilter = calls.find((call) => call.args[0] === 'token_hash' && call.args[1] === 'in')
    expect(hashFilter?.args[2]).toEqual([hashToken('lina', config)])
    expect(havingThreshold(calls.find((call) => call.method === 'having')?.args[0])).toBe(1)
  })

  it('keeps the longest prefix selected under the existing field token budget', async () => {
    const config = { ...resolveSearchConfig(), enablePartials: true, minTokenLength: 3, maxTokensPerField: 1 }
    const { db, calls } = createKyselyMock([{ entity_id: 'a' }])
    const result = await findEntityIdsBySearchTokens({ ...baseInput, db, query: 'Lina Lowe', config })

    expect(calls).toContainEqual({ method: 'where', args: ['token_hash', 'in', [hashToken('lin', config)]] })
    expect(result).toEqual({ matched: true, ids: ['a'] })
  })

  it('returns the matched ids and drops non-string rows', async () => {
    const { db, tableNameRef } = createKyselyMock([
      { entity_id: 'id-1' },
      { entity_id: null },
      { entity_id: 42 },
      { entity_id: '' },
      { entity_id: 'id-2' },
    ])
    const result = await findEntityIdsBySearchTokens({ ...baseInput, db })
    expect(result).toEqual({ matched: true, ids: ['id-1', 'id-2'] })
    expect(tableNameRef.value).toBe('search_tokens')
  })

  it('reports an empty match instead of a skip when nothing matched', async () => {
    const { db } = createKyselyMock([])
    const result = await findEntityIdsBySearchTokens({ ...baseInput, db })
    expect(result).toEqual({ matched: true, ids: [] })
  })

  it('narrows a single field with equality and multiple fields with IN', async () => {
    const single = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db: single.db, fields: ['name'] })
    expect(single.calls).toContainEqual({ method: 'where', args: ['field', '=', 'name'] })

    const multi = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db: multi.db, fields: ['name', 'email'] })
    expect(multi.calls).toContainEqual({ method: 'where', args: ['field', 'in', ['name', 'email']] })
  })

  it('omits the field predicate when no fields are supplied', async () => {
    const { db, calls } = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db, fields: [] })
    expect(calls.some((call) => call.args[0] === 'field')).toBe(false)
  })

  it('omits tenant and organization predicates when the scope is absent', async () => {
    const { db, calls } = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db })
    expect(rawWhereFragments(calls)).toEqual([])
    expect(calls.some((call) => call.args[0] === 'organization_id')).toBe(false)
  })

  it('emits an index-usable IS NULL tenant predicate for an explicit null tenant and equality for a string tenant', async () => {
    const nullTenant = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db: nullTenant.db, scope: { tenantId: null } })
    expect(nullTenant.calls).toContainEqual({ method: 'where', args: ['tenant_id', 'is', null] })
    expect(rawWhereFragments(nullTenant.calls)).toEqual([])

    const concreteTenant = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db: concreteTenant.db, scope: { tenantId: 'tenant-1' } })
    expect(concreteTenant.calls).toContainEqual({ method: 'where', args: ['tenant_id', '=', 'tenant-1'] })
    expect(rawWhereFragments(concreteTenant.calls)).toEqual([])
  })

  it('emits an index-usable IS NULL organization predicate for an explicit null organization', async () => {
    const { db, calls } = createKyselyMock([])
    await findEntityIdsBySearchTokens({ ...baseInput, db, scope: { organizationId: null } })
    expect(calls).toContainEqual({ method: 'where', args: ['organization_id', 'is', null] })
    expect(rawWhereFragments(calls)).toEqual([])
  })

  it('fails closed with zero SQL when organizationIds is explicitly empty and omits org filter when null/undefined', async () => {
    const emptyOrg = createKyselyMock([{ entity_id: 'should-not-match' }])
    const emptyRes = await findEntityIdsBySearchTokens({
      ...baseInput,
      db: emptyOrg.db,
      scope: { tenantId: 'tenant-1', organizationIds: [] },
    })
    expect(emptyRes).toEqual({ matched: true, ids: [] })
    expect(emptyOrg.builder.execute).not.toHaveBeenCalled()

    const allOrgs = createKyselyMock([{ entity_id: 'a' }])
    await findEntityIdsBySearchTokens({
      ...baseInput,
      db: allOrgs.db,
      scope: { tenantId: 'tenant-1', organizationIds: null },
    })
    expect(allOrgs.calls.some((call) => call.args[0] === 'organization_id')).toBe(false)
  })

  it('uses non-prefix-pruning query tokenization when fields include a longTextFields column', async () => {
    const config = resolveSearchConfig()
    const longText = createKyselyMock([{ entity_id: 'a' }])
    await findEntityIdsBySearchTokens({
      ...baseInput,
      db: longText.db,
      fields: ['description'],
      query: 'anna annabelle',
      config,
    })
    const longTextHashes = longText.calls.find((call) => call.args[0] === 'token_hash' && call.args[1] === 'in')?.args[2]
    expect(longTextHashes).toEqual([hashToken('anna', config), hashToken('annabelle', config)])

    const shortField = createKyselyMock([{ entity_id: 'a' }])
    await findEntityIdsBySearchTokens({
      ...baseInput,
      db: shortField.db,
      fields: ['display_name'],
      query: 'anna annabelle',
      config,
    })
    const shortHashes = shortField.calls.find((call) => call.args[0] === 'token_hash' && call.args[1] === 'in')?.args[2]
    expect(shortHashes).toEqual([hashToken('annabelle', config)])
  })

  it('prefers a concrete organization over the visible-organization list', async () => {
    const { db, calls } = createKyselyMock([])
    await findEntityIdsBySearchTokens({
      ...baseInput,
      db,
      scope: { organizationId: 'org-1', organizationIds: ['org-1', 'org-2'] },
    })
    expect(calls).toContainEqual({ method: 'where', args: ['organization_id', '=', 'org-1'] })
    expect(calls.some((call) => call.args[1] === 'in' && call.args[0] === 'organization_id')).toBe(false)
  })

  it('falls back to the visible-organization list when no organization is selected', async () => {
    const { db, calls } = createKyselyMock([])
    await findEntityIdsBySearchTokens({
      ...baseInput,
      db,
      scope: { organizationIds: ['org-1', 'org-2'] },
    })
    expect(calls).toContainEqual({ method: 'where', args: ['organization_id', 'in', ['org-1', 'org-2']] })
  })
})

describe('findEntityIdsBySearchTokensCompat', () => {
  beforeEach(() => {
    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
  })

  it('returns null only for a blank query', async () => {
    const { db } = createKyselyMock([])
    await expect(findEntityIdsBySearchTokensCompat({
      db,
      entityType: 'customers:customer_entity',
      query: ' ',
    })).resolves.toBeNull()
  })

  it('returns an empty array for the remaining skip reasons', async () => {
    const noTokens = createKyselyMock([])
    await expect(findEntityIdsBySearchTokensCompat({
      db: noTokens.db,
      entityType: 'customers:customer_entity',
      query: '!',
    })).resolves.toEqual([])

    const disabled = createKyselyMock([])
    await expect(findEntityIdsBySearchTokensCompat({
      db: disabled.db,
      entityType: 'customers:customer_entity',
      query: 'Hello',
      config: { ...resolveSearchConfig(), enabled: false },
    })).resolves.toEqual([])
  })

  it('returns the matched ids', async () => {
    const { db } = createKyselyMock([{ entity_id: 'id-1' }])
    await expect(findEntityIdsBySearchTokensCompat({
      db,
      entityType: 'customers:customer_entity',
      query: 'Hello',
    })).resolves.toEqual(['id-1'])
  })
})

describe('findEntityIdsBySearchTokensAcrossSources', () => {
  beforeEach(() => {
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
  })

  function createCapturingKysely(rows: Array<{ entity_id: unknown }>) {
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const originalExecute = db.getExecutor().executeQuery.bind(db.getExecutor())
    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (compiledQuery) => {
      executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
      return { rows }
    })
    void originalExecute
    return { db, executed }
  }

  const sources = [
    { entityType: 'customers:customer_entity', fields: ['display_name', 'description'] },
    {
      entityType: 'customers:customer_person_profile',
      fields: ['first_name', 'last_name'],
      mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
    },
  ]

  it('merges multiple sources in a single UNION ALL SQL query with strict tenant/org scoping and mapped join org consistency', async () => {
    const { db, executed } = createCapturingKysely([{ entity_id: 'ent-1' }])
    const res = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources,
      query: 'Discuss pricing',
      scope: { tenantId: 'tenant-1', organizationIds: ['org-1', 'org-2'] },
    })

    expect(res).toEqual({ matched: true, ids: ['ent-1'] })
    expect(executed).toHaveLength(1)
    const sqlText = executed[0].sql.toLowerCase()
    expect(sqlText).toContain('union all')
    expect(sqlText).toContain('inner join "customer_people" as m on "m"."id"::text = st.entity_id')
    expect(sqlText).toContain('st.tenant_id =')
    expect(sqlText).toContain('"m"."tenant_id" =')
    expect(sqlText).toContain('"st"."organization_id" = any(')
    expect(sqlText).toContain('"m"."organization_id" = any(')
    expect(sqlText).toContain('"m"."organization_id" is not distinct from st.organization_id')
    expect(sqlText).toContain('group by combined.resolved_entity_id having count(distinct combined.token_hash) >=')
  })

  it('uses SELECT DISTINCT without GROUP BY for a single-word cross-source query', async () => {
    const { db, executed } = createCapturingKysely([{ entity_id: 'ent-1' }])
    await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources,
      query: 'Discuss',
      scope: { tenantId: 'tenant-1', organizationIds: null },
    })

    expect(executed).toHaveLength(1)
    const sqlText = executed[0].sql.toLowerCase()
    expect(sqlText).toContain('select distinct combined.resolved_entity_id as entity_id')
    expect(sqlText).not.toContain('group by')
    expect(sqlText).not.toContain('"st"."organization_id" =')
    expect(sqlText).toContain('"m"."organization_id" is not distinct from st.organization_id')
  })

  it('Low-7a: binds m.<tenantCol> IS NOT DISTINCT FROM st.tenant_id and m.<orgCol> IS NOT DISTINCT FROM st.organization_id on legacy cross-tenant mapToEntityIds', async () => {
    const { db, executed } = createCapturingKysely([{ entity_id: 'ent-1' }])
    await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: [
        { entityType: 'customers:customer_entity', fields: ['display_name'] },
        {
          entityType: 'customers:customer_person_profile',
          fields: ['first_name'],
          mapToEntityIds: {
            table: 'customer_people',
            targetColumn: 'entity_id',
            tenantColumn: 'custom_tenant_id',
            organizationColumn: 'custom_org_id',
          },
        },
      ],
      query: 'Discuss',
      scope: { tenantId: undefined },
    })

    expect(executed).toHaveLength(1)
    const sqlText = executed[0].sql.toLowerCase()
    expect(sqlText).toContain('"m"."custom_tenant_id" is not distinct from st.tenant_id')
    expect(sqlText).toContain('"m"."custom_org_id" is not distinct from st.organization_id')
  })

  it('fails closed with zero SQL on empty organizationIds and rejects unsafe SQL identifiers', async () => {
    const { db, executed } = createCapturingKysely([{ entity_id: 'ent-1' }])
    const emptyRes = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources,
      query: 'Discuss',
      scope: { tenantId: 'tenant-1', organizationIds: [] },
    })
    expect(emptyRes).toEqual({ matched: true, ids: [] })
    expect(executed).toHaveLength(0)

    await expect(
      findEntityIdsBySearchTokensAcrossSources({
        db,
        sources: [
          {
            entityType: 'customers:customer_person_profile',
            fields: ['first_name'],
            mapToEntityIds: { table: 'customer_people; drop table users', targetColumn: 'entity_id' },
          },
        ],
        query: 'Discuss',
      }),
    ).rejects.toThrow('[internal] Invalid SQL identifier')
  })
})

describe('compact_v2 tokenLookup (keyed int8 HMAC, compact dict IDs, uuid joins, dual-read, superadmin)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('compact_v2')
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'test-instance-key-v1'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'test-tenant-fallback-key'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    setSearchTokenStorageModeForTests(null)
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
  })

  function createCompactCapturingDb(responder: (sqlText: string, params: readonly unknown[]) => Array<Record<string, unknown>>) {
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (compiledQuery) => {
      executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
      return { rows: responder(compiledQuery.sql, compiledQuery.parameters) }
    })
    return { db, executed }
  }

  it('uses int8 bigint[] HMAC hashes and compact dict IDs for single-source lookup', async () => {
    const { db, executed } = createCompactCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) return [{ id: 11, name: 'customers:customer_entity' }]
      if (sqlText.includes('search_token_fields')) return [{ id: 22, name: 'display_name' }]
      return [{ entity_id: '00000000-0000-4000-8000-000000000001' }]
    })

    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'customers:customer_entity',
      query: 'Acme Corp',
      fields: ['display_name'],
      scope: { tenantId: '00000000-0000-4000-8000-0000000000aa', organizationIds: ['00000000-0000-4000-8000-0000000000bb'] },
    })

    expect(res).toEqual({ matched: true, ids: ['00000000-0000-4000-8000-000000000001'] })
    const tokenQuery = executed.find((entry) => entry.sql.includes('from "search_tokens"') || entry.sql.includes('from search_tokens'))
    expect(tokenQuery).toBeDefined()
    expect(tokenQuery!.sql.toLowerCase()).toContain('::bigint[]')
    expect(tokenQuery!.parameters).toContain(11)
    expect(tokenQuery!.parameters).toContain(22)
  })

  it('uses word-slot CASE HAVING during dual-read key rotation so rotated keys never double-count', async () => {
    const key1 = deriveSearchTokenKey(Buffer.alloc(32, 1), { tenantId: 't-rot' })
    const key2 = deriveSearchTokenKey(Buffer.alloc(32, 2), { tenantId: 't-rot' })
    const encryptionService = {
      isEnabled: () => true,
      getReadDeks: async () => [
        { tenantId: 't-rot', key: Buffer.alloc(32, 1).toString('base64') },
        { tenantId: 't-rot', key: Buffer.alloc(32, 2).toString('base64') },
      ],
    }

    const { db, executed } = createCompactCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) return [{ id: 5, name: 'customers:customer_entity' }]
      return [{ entity_id: '00000000-0000-4000-8000-000000000009' }]
    })

    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'customers:customer_entity',
      query: 'alpha beta',
      scope: { tenantId: 't-rot' },
      keyDeps: { encryptionService: encryptionService as never },
    })

    expect(res).toEqual({ matched: true, ids: ['00000000-0000-4000-8000-000000000009'] })
    const tokenQuery = executed.find((entry) => entry.sql.toLowerCase().includes('from search_tokens') || entry.sql.toLowerCase().includes('from "search_tokens"'))
    expect(tokenQuery).toBeDefined()
    expect(tokenQuery!.sql.toLowerCase()).toContain('case when')
    const expectedAlphaHash1 = hashSearchToken('alpha', key1).hash
    const expectedAlphaHash2 = hashSearchToken('alpha', key2).hash
    expect(JSON.stringify(tokenQuery!.parameters)).toContain(expectedAlphaHash1)
    expect(JSON.stringify(tokenQuery!.parameters)).toContain(expectedAlphaHash2)
  })

  it('joins mapping tables directly on uuid without ::text cast in compact_v2 cross-source UNION ALL', async () => {
    const { db, executed } = createCompactCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) {
        return [
          { id: 1, name: 'customers:customer_entity' },
          { id: 2, name: 'customers:customer_person_profile' },
        ]
      }
      if (sqlText.includes('search_token_fields')) {
        return [
          { id: 10, name: 'display_name' },
          { id: 11, name: 'first_name' },
        ]
      }
      return [{ entity_id: '00000000-0000-4000-8000-000000000005' }]
    })

    const res = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: [
        { entityType: 'customers:customer_entity', fields: ['display_name'] },
        {
          entityType: 'customers:customer_person_profile',
          fields: ['first_name'],
          mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
        },
      ],
      query: 'Discuss pricing',
      scope: { tenantId: '00000000-0000-4000-8000-0000000000aa' },
    })

    expect(res).toEqual({ matched: true, ids: ['00000000-0000-4000-8000-000000000005'] })
    const unionQuery = executed.find((entry) => entry.sql.toLowerCase().includes('union all'))
    expect(unionQuery).toBeDefined()
    expect(unionQuery!.sql.toLowerCase()).toContain('inner join "customer_people" as m on "m"."id" = st.entity_id')
    expect(unionQuery!.sql.toLowerCase()).not.toContain('"m"."id"::text = st.entity_id')
    expect(unionQuery!.sql.toLowerCase()).toContain('"m"."organization_id" is not distinct from st.organization_id')
  })

  it('keyset-pages all non-null tenants with pageSize=2, queries null-tenant once, and deduplicates ids (single-source)', async () => {
    const T1 = '00000000-0000-4000-8000-000000000001'
    const T2 = '00000000-0000-4000-8000-000000000002'
    const T3 = '00000000-0000-4000-8000-000000000003'
    const T4 = '00000000-0000-4000-8000-000000000004'
    const allTenants = [T1, T2, T3, T4]
    const DUPLICATE_ID = '00000000-0000-4000-8000-0000000000aa'
    const PAGE2_ID = '00000000-0000-4000-8000-0000000000bb'
    const NULL_TENANT_ID = '00000000-0000-4000-8000-0000000000cc'

    let unnestCall = 0
    const { db, executed } = createCompactCapturingDb((sqlText, params) => {
      const lower = sqlText.toLowerCase()
      if (lower.includes('search_token_entity_types')) return [{ id: 3, name: 'auth:user' }]
      if (lower.includes('select distinct tenant_id')) {
        const limit = Number(params[params.length - 1])
        const cursor = lower.includes('tenant_id >') ? String(params[params.length - 2]) : null
        const remaining = cursor ? allTenants.filter((t) => t > cursor) : allTenants
        return remaining.slice(0, limit).map((tenant_id) => ({ tenant_id }))
      }
      if (lower.includes('select 1') && lower.includes('tenant_id is null')) {
        return [{ '?column?': 1 }]
      }
      if (lower.includes('unnest(')) {
        unnestCall += 1
        if (unnestCall === 1) return [{ entity_id: DUPLICATE_ID }]
        return [{ entity_id: DUPLICATE_ID }, { entity_id: PAGE2_ID }]
      }
      if (lower.includes('st.tenant_id is null')) {
        return [{ entity_id: DUPLICATE_ID }, { entity_id: NULL_TENANT_ID }]
      }
      return []
    })

    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'admin',
      scope: { tenantId: undefined },
      config: { ...resolveSearchConfig(), maxCrossTenantScopes: 2 },
    })

    expect(res).toEqual({
      matched: true,
      ids: [DUPLICATE_ID, PAGE2_ID, NULL_TENANT_ID],
    })

    const discoveryQueries = executed.filter((entry) => entry.sql.toLowerCase().includes('select distinct tenant_id'))
    expect(discoveryQueries).toHaveLength(3)
    expect(discoveryQueries[0].sql.toLowerCase()).toContain('tenant_id is not null')
    expect(discoveryQueries[0].sql.toLowerCase()).toContain('order by tenant_id asc')
    expect(discoveryQueries[0].sql.toLowerCase()).not.toContain('tenant_id >')
    expect(discoveryQueries[1].sql.toLowerCase()).toContain('tenant_id >')
    expect(discoveryQueries[1].parameters).toContain(T2)
    expect(discoveryQueries[2].parameters).toContain(T4)

    const unnestQueries = executed.filter((entry) => entry.sql.toLowerCase().includes('unnest('))
    expect(unnestQueries).toHaveLength(2)
    // Each tenant produces 2 dual-domain candidate hashes (plaintext + encrypted) per query word
    expect(unnestQueries[0].parameters[0]).toEqual([T1, T1, T2, T2])
    expect(unnestQueries[1].parameters[0]).toEqual([T3, T3, T4, T4])

    const nullProbes = executed.filter(
      (entry) => entry.sql.toLowerCase().includes('select 1') && entry.sql.toLowerCase().includes('tenant_id is null'),
    )
    expect(nullProbes).toHaveLength(1)
    const nullLookups = executed.filter((entry) => entry.sql.toLowerCase().includes('st.tenant_id is null'))
    expect(nullLookups).toHaveLength(1)
  })

  it('keyset-pages all non-null tenants and queries null-tenant once for multi-source cross-tenant lookup', async () => {
    const T1 = '00000000-0000-4000-8000-000000000001'
    const T2 = '00000000-0000-4000-8000-000000000002'
    const T3 = '00000000-0000-4000-8000-000000000003'
    const allTenants = [T1, T2, T3]
    const ID_1 = '00000000-0000-4000-8000-000000000101'
    const ID_3 = '00000000-0000-4000-8000-000000000103'
    const ID_NULL = '00000000-0000-4000-8000-000000000199'

    let unnestCall = 0
    const { db, executed } = createCompactCapturingDb((sqlText, params) => {
      const lower = sqlText.toLowerCase()
      if (lower.includes('search_token_entity_types')) {
        return [
          { id: 1, name: 'auth:user' },
          { id: 2, name: 'auth:user_alias' },
        ]
      }
      if (lower.includes('select distinct tenant_id')) {
        const limit = Number(params[params.length - 1])
        const cursor = lower.includes('tenant_id >') ? String(params[params.length - 2]) : null
        const remaining = cursor ? allTenants.filter((t) => t > cursor) : allTenants
        return remaining.slice(0, limit).map((tenant_id) => ({ tenant_id }))
      }
      if (lower.includes('select 1') && lower.includes('tenant_id is null')) {
        return [{ '?column?': 1 }]
      }
      if (lower.includes('unnest(')) {
        unnestCall += 1
        return unnestCall === 1 ? [{ entity_id: ID_1 }] : [{ entity_id: ID_1 }, { entity_id: ID_3 }]
      }
      if (lower.includes('st.tenant_id is null')) {
        return [{ entity_id: ID_NULL }, { entity_id: ID_3 }]
      }
      return []
    })

    const res = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: [
        { entityType: 'auth:user' },
        {
          entityType: 'auth:user_alias',
          mapToEntityIds: { table: 'user_aliases', targetColumn: 'user_id' },
        },
      ],
      query: 'alpha beta',
      scope: { tenantId: undefined },
      config: { ...resolveSearchConfig(), maxCrossTenantScopes: 2 },
    })

    expect(res).toEqual({ matched: true, ids: [ID_1, ID_3, ID_NULL] })

    const discoveryQueries = executed.filter((entry) => entry.sql.toLowerCase().includes('select distinct tenant_id'))
    expect(discoveryQueries).toHaveLength(2)
    expect(discoveryQueries[1].parameters).toContain(T2)

    const unnestQueries = executed.filter((entry) => entry.sql.toLowerCase().includes('unnest('))
    expect(unnestQueries).toHaveLength(2)
    expect(unnestQueries[0].sql.toLowerCase()).toContain('group by combined.tenant_id, combined.resolved_entity_id')
    expect(unnestQueries[0].sql.toLowerCase()).toContain('"m"."organization_id" is not distinct from st.organization_id')

    const nullProbes = executed.filter(
      (entry) => entry.sql.toLowerCase().includes('select 1') && entry.sql.toLowerCase().includes('tenant_id is null'),
    )
    expect(nullProbes).toHaveLength(1)
    const nullLookups = executed.filter((entry) => entry.sql.toLowerCase().includes('st.tenant_id is null'))
    expect(nullLookups).toHaveLength(1)
    expect(nullLookups[0].sql.toLowerCase()).toContain('"m"."organization_id" is not distinct from st.organization_id')
  })

  it('propagates key resolution errors fail-closed on a later keyset page (single-source and multi-source)', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const T1 = '00000000-0000-4000-8000-000000000001'
    const T2 = '00000000-0000-4000-8000-000000000002'
    const T3 = '00000000-0000-4000-8000-000000000003'
    const allTenants = [T1, T2, T3]

    const failingEncryptionService = {
      isEnabled: () => true,
      getReadDeks: jest.fn(async (tenantId: string) => {
        if (tenantId === T3) {
          throw new Error('KMS outage on page 2 tenant')
        }
        return [{ tenantId, key: Buffer.alloc(32, tenantId === T1 ? 1 : 2).toString('base64') }]
      }),
    }

    const createDb = () =>
      createCompactCapturingDb((sqlText, params) => {
        const lower = sqlText.toLowerCase()
        if (lower.includes('search_token_entity_types')) {
          return [
            { id: 1, name: 'auth:user' },
            { id: 2, name: 'auth:user_alias' },
          ]
        }
        if (lower.includes('select distinct tenant_id')) {
          const limit = Number(params[params.length - 1])
          const cursor = lower.includes('tenant_id >') ? String(params[params.length - 2]) : null
          const remaining = cursor ? allTenants.filter((t) => t > cursor) : allTenants
          return remaining.slice(0, limit).map((tenant_id) => ({ tenant_id }))
        }
        if (lower.includes('unnest(')) {
          return [{ entity_id: '00000000-0000-4000-8000-000000000099' }]
        }
        return []
      })

    const single = createDb()
    await expect(
      findEntityIdsBySearchTokens({
        db: single.db,
        entityType: 'auth:user',
        query: 'admin',
        scope: { tenantId: undefined },
        config: { ...resolveSearchConfig(), maxCrossTenantScopes: 2 },
        keyDeps: { encryptionService: failingEncryptionService as never },
      }),
    ).rejects.toThrow()
    expect(failingEncryptionService.getReadDeks).toHaveBeenCalledWith(T3)

    failingEncryptionService.getReadDeks.mockClear()
    const multi = createDb()
    await expect(
      findEntityIdsBySearchTokensAcrossSources({
        db: multi.db,
        sources: [
          { entityType: 'auth:user' },
          {
            entityType: 'auth:user_alias',
            mapToEntityIds: { table: 'user_aliases', targetColumn: 'user_id' },
          },
        ],
        query: 'admin',
        scope: { tenantId: undefined },
        config: { ...resolveSearchConfig(), maxCrossTenantScopes: 2 },
        keyDeps: { encryptionService: failingEncryptionService as never },
      }),
    ).rejects.toThrow()
    expect(failingEncryptionService.getReadDeks).toHaveBeenCalledWith(T3)
  })

  it('omits field = search_text predicate in legacy_v1_with_shadow mode so dropped aggregate rows remain searchable', async () => {
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const { db, executed } = createCompactCapturingDb(() => [{ entity_id: 'legacy-1' }])
    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'customers:customer_entity',
      query: 'Acme',
      fields: ['search_text'],
      scope: { tenantId: 't1' },
    })
    expect(res).toEqual({ matched: true, ids: ['legacy-1'] })
    expect(executed[0]!.sql.toLowerCase()).not.toContain('"field"')
  })

  it('applies maxQueryTerms to long-text lookups in single-source and cross-source queries', async () => {
    const config = { ...resolveSearchConfig(), maxQueryTerms: 2 }
    const tenantId = '00000000-0000-4000-8000-0000000000aa'
    const singleDb = createCompactCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) return [{ id: 1, name: 'customers:customer_entity' }]
      if (sqlText.includes('search_token_fields')) return [{ id: 2, name: 'description' }]
      return [{ entity_id: '00000000-0000-4000-8000-000000000001' }]
    })

    await findEntityIdsBySearchTokens({
      db: singleDb.db,
      entityType: 'customers:customer_entity',
      query: 'alpha bravo charlie delta',
      fields: ['description'],
      scope: { tenantId },
      config,
    })

    const singleQuery = singleDb.executed.find((entry) => entry.sql.toLowerCase().includes('from search_tokens'))
    expect(singleQuery).toBeDefined()
    const singleHashesParam = singleQuery!.parameters.find((param) => Array.isArray(param)) as string[]
    // 2 capped query words × 2 HKDF domains (plaintext + encrypted) = 4 candidate hashes
    expect(singleHashesParam).toHaveLength(4)
    expect(singleQuery!.parameters).toContain(2)

    const crossDb = createCompactCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) {
        return [
          { id: 1, name: 'customers:customer_entity' },
          { id: 2, name: 'customers:customer_person_profile' },
        ]
      }
      if (sqlText.includes('search_token_fields')) {
        return [
          { id: 10, name: 'description' },
          { id: 11, name: 'first_name' },
        ]
      }
      return [{ entity_id: '00000000-0000-4000-8000-000000000001' }]
    })

    await findEntityIdsBySearchTokensAcrossSources({
      db: crossDb.db,
      sources: [
        { entityType: 'customers:customer_entity', fields: ['description'] },
        {
          entityType: 'customers:customer_person_profile',
          fields: ['first_name'],
          mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
        },
      ],
      query: 'alpha bravo charlie delta',
      scope: { tenantId },
      config,
    })

    const crossQuery = crossDb.executed.find((entry) => entry.sql.toLowerCase().includes('union all'))
    expect(crossQuery).toBeDefined()
    const crossHashesParam = crossQuery!.parameters.find((param) => Array.isArray(param)) as string[]
    // 2 capped query words × 2 HKDF domains (plaintext + encrypted) = 4 candidate hashes
    expect(crossHashesParam).toHaveLength(4)
  })

  it('resolves cross-tenant read keys with bounded concurrency (16) and deterministic unnest vector ordering', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantIds = Array.from({ length: 24 }, (_, idx) =>
      `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    )

    let active = 0
    let peak = 0
    const encryptionService = {
      isEnabled: () => true,
      getReadDeks: jest.fn(async (tenantId: string) => {
        active += 1
        peak = Math.max(peak, active)
        const idx = tenantIds.indexOf(tenantId)
        // Earlier tenants delay longer to prove output ordering stays deterministic
        await new Promise((resolve) => setTimeout(resolve, (tenantIds.length - idx) % 5))
        active -= 1
        return [{ tenantId, key: Buffer.alloc(32, (idx % 200) + 1).toString('base64') }]
      }),
    }

    const { db, executed } = createCompactCapturingDb((sqlText) => {
      const lower = sqlText.toLowerCase()
      if (lower.includes('search_token_entity_types')) return [{ id: 3, name: 'auth:user' }]
      if (lower.includes('select distinct tenant_id')) {
        return tenantIds.map((tenant_id) => ({ tenant_id }))
      }
      if (lower.includes('unnest(')) return [{ entity_id: '00000000-0000-4000-8000-000000000999' }]
      return []
    })

    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'admin',
      scope: { tenantId: undefined },
      config: { ...resolveSearchConfig(), maxCrossTenantScopes: 50 },
      keyDeps: { encryptionService: encryptionService as never },
    })

    expect(res).toEqual({ matched: true, ids: ['00000000-0000-4000-8000-000000000999'] })
    expect(peak).toBe(16)
    const unnestQuery = executed.find((entry) => entry.sql.toLowerCase().includes('unnest('))
    expect(unnestQuery).toBeDefined()
    // Deterministic tenant ordering with 2 dual-domain candidate hashes per tenant
    expect(unnestQuery!.parameters[0]).toEqual(tenantIds.flatMap((id) => [id, id]))
  })

  it('reports multi-field subquery support from the active provider and returns null for legacy single-field providers', () => {
    const compileDb = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    try {
      expect(supportsMultiFieldSearchTokenSubquery()).toBe(true)

      const stockProvider = getActiveSearchTokenProvider()
      const legacyProvider = {
        ...stockProvider,
        buildMultiFieldPositiveSubquery: undefined,
      }
      registerDefaultSearchTokenProviderFactory(() => legacyProvider)

      expect(supportsMultiFieldSearchTokenSubquery()).toBe(false)

      let builtResult: unknown = 'unset'
      compileDb
        .selectFrom('catalog_product_variants as b')
        .select('b.id')
        .where((eb) => {
          builtResult = buildMultiFieldSearchTokensSubquery({
            eb,
            alias: 'st_legacy_check',
            entity: 'catalog:catalog_product_variant',
            fields: ['name', 'sku'],
            tokens: ['alpha'],
            legacyHashes: ['legacy_alpha'],
            applyOrganizationScope: (q) => q,
            compactContext: null,
          })
          return sql<boolean>`true`
        })
        .compile()

      expect(builtResult).toBeNull()
    } finally {
      resetSearchTokenProviderRegistryForTests()
    }
  })
})
