import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import {
  findEntityIdsBySearchTokens,
  findEntityIdsBySearchTokensAcrossSources,
  findEntityIdsBySearchTokensCompat,
} from '../tokenLookup'
import { resolveSearchConfig } from '../config'
import { hashToken, tokenizeQuery } from '../tokenize'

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

  it('merges multiple sources in a single UNION ALL SQL query with strict tenant/org scoping and no IS NOT DISTINCT FROM', async () => {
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
    expect(sqlText).toContain('st.organization_id = any(')
    expect(sqlText).toContain('"m"."organization_id" = any(')
    expect(sqlText).toContain('group by combined.resolved_entity_id having count(distinct combined.token_hash) >=')
    expect(sqlText).not.toContain('is not distinct from')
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
    expect(sqlText).not.toContain('organization_id')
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
