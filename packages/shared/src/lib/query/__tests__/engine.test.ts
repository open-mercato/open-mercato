import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { BasicQueryEngine } from '../engine'
import { queryExportContinuation } from '../export-continuation'
import { SortDir, type QueryOptions } from '../types'
import { EncryptionUnavailableError } from '../../encryption/encryptionUnavailableError'
import { encryptWithAesGcm, generateDek } from '../../encryption/aes'
import { TenantDataEncryptionService } from '../../encryption/tenantDataEncryptionService'
import { runInOwnedRequestScope } from '../../di/request-scope'
import { registerModules } from '../../i18n/server'
import { clearSearchTokenPresenceCache } from '../../search/availability'
import { clearSearchTokenDictionaryCache } from '../../search/dictionary'
import { clearSearchTokenKeyCache } from '../../search/tokenKey'
import { clearSearchFieldPolicyCache } from '../../search/fieldPolicy'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '../../../modules/search'
import { invalidateAllSearchTokenSchemaCaches, setSearchTokenStorageModeForTests } from '../../search/storageMode'
import { clearEncryptedLikeFieldsCache, clearColumnExistsCache, columnExistsCacheSize } from '../engine'
import { registerLoggerExtension, type LoggerExtensionRecord } from '../../logger'
import { resetCiphertextLikeWarnCache } from '../ciphertext-search-warning'
import { resolveSearchConfig } from '../../search/config'
import { hashToken } from '../../search/tokenize'
import { createCaptureDb } from '../../testing/captureKysely'
import { IMMUTABLE_UNACCENT_FUNCTION } from '../../db/accentInsensitiveSearch'

// The token-presence answer is cached process-wide (TTL); without clearing it,
// probe-count assertions would observe hits from earlier tests in this file.
beforeEach(() => {
  clearSearchTokenPresenceCache()
  clearSearchTokenDictionaryCache()
  setSearchTokenStorageModeForTests('legacy_v1')
  clearEncryptedLikeFieldsCache()
  clearColumnExistsCache()
})

afterAll(() => {
  setSearchTokenStorageModeForTests(null)
})

// Mock modules with one entity extension
const mockModules = [
  { id: 'auth', entityExtensions: [ { base: 'auth:user', extension: 'my_module:user_profile', join: { baseKey: 'id', extensionKey: 'user_id' } } ] },
  {
    id: 'example',
    entityExtensions: [
      // Declares `table` explicitly; the derived plural now agrees with it.
      { base: 'customers:customer_entity', extension: 'example:example_customer_priority', join: { baseKey: 'id', extensionKey: 'customer_id' }, table: 'example_customer_priorities' },
      // No `table`: exercises the derived-plural fallback.
      { base: 'auth:role', extension: 'example:example_role_policy', join: { baseKey: 'id', extensionKey: 'role_id' } },
      // `table` is not a bare identifier, so the engine must refuse it.
      { base: 'auth:session', extension: 'example:example_session_note', join: { baseKey: 'id', extensionKey: 'session_id' }, table: 'notes"; drop table users --' },
    ],
  },
]

// Register modules for the registration-based pattern
registerModules(mockModules as any)

type FakeData = Record<string, any[]>

function cloneRows(rows: any[] | undefined): any[] {
  if (!rows) return []
  return rows.map((row) => ({ ...row }))
}

/**
 * Build a fake Kysely that mimics the fluent API used by BasicQueryEngine.
 * Records operations on each SelectQueryBuilder so tests can inspect:
 *  - _ops.table / _ops.alias    — starting table (selectFrom target)
 *  - _ops.wheres                — `[type, ...args]` tuples
 *  - _ops.joins                 — `[{ type, aliasObj, conditions }]`
 *  - _ops.orderBys              — `[[column, dir]]`
 *  - _ops.groups                — grouped columns
 *  - _ops.selects               — select arguments
 *  - _ops.limits / _ops.offsets — pagination knobs
 */
function createFakeKysely(overrides?: FakeData) {
  const calls: any[] = []
  const defaultData: FakeData = {
    custom_field_defs: [
      { key: 'vip', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'boolean' },
      { key: 'industry', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'select' },
    ],
    custom_field_values: [],
  }
  const sourceData = { ...defaultData, ...(overrides || {}) }
  const data: FakeData = Object.fromEntries(
    Object.entries(sourceData).map(([table, rows]) => [table, cloneRows(rows)])
  )

  function parseTableSpec(spec: unknown): { table: string; alias: string | null } {
    if (typeof spec !== 'string') return { table: String(spec || ''), alias: null }
    const asMatch = /^(.+?)\s+as\s+(.+)$/i.exec(spec)
    if (asMatch) return { table: asMatch[1].trim(), alias: asMatch[2].trim() }
    return { table: spec, alias: null }
  }

  function createExpressionBuilder() {
    const eb: any = (column: any, op: any, value: any) => ({ kind: 'cmp', column, op, value })
    eb.and = (parts: any[]) => ({ kind: 'and', parts })
    eb.or = (parts: any[]) => ({ kind: 'or', parts })
    eb.not = (part: any) => ({ kind: 'not', part })
    eb.exists = (sub: any) => ({ kind: 'exists', sub })
    eb.val = (value: any) => ({ kind: 'val', value })
    eb.ref = (name: string) => ({ kind: 'ref', name })
    eb.selectFrom = (spec: any) => builderFor(spec)
    return eb
  }

  function normalizeWhereArgs(args: any[]): any[] {
    if (args.length === 1 && typeof args[0] === 'function') {
      const produced = args[0](createExpressionBuilder())
      if (produced && produced.kind === 'or') return ['or', produced.parts]
      if (produced && produced.kind === 'exists') return ['exists', produced.sub]
      if (produced && produced.kind === 'not' && produced.part?.kind === 'exists') return ['notExists', produced.part.sub]
      return ['expr', produced]
    }
    // (col, op, value) or sql template
    return args
  }

  function recordJoin(ops: any, type: 'left' | 'inner', spec: any, fn: Function) {
    const parsed = parseTableSpec(spec)
    const aliasObj = parsed.alias ? { [parsed.alias]: parsed.table } : { [parsed.table]: parsed.table }
    const entry: any = { type, aliasObj, conditions: [] as any[] }
    const ctx: any = {}
    ctx.on = (left: any, op?: any, right?: any) => {
      if (typeof left === 'function') {
        const expr = left(createExpressionBuilder())
        entry.conditions.push({ method: 'on', expr })
      } else {
        entry.conditions.push({ method: 'on', args: [left, op, right] })
      }
      return ctx
    }
    ctx.onRef = (left: any, op: any, right: any) => {
      entry.conditions.push({ method: 'on', args: [left, op, right] })
      return ctx
    }
    const result = fn(ctx)
    // onRef/on chain returns ctx; nothing else to do
    void result
    ops.joins.push(entry)
  }

  function makeBuilder(ops: any, record: boolean): any {
    const b: any = {
      _ops: ops,
      select(this: any, ...cols: any[]) {
        if (cols.length === 1 && Array.isArray(cols[0])) this._ops.selects.push(...cols[0])
        else this._ops.selects.push(...cols)
        return this
      },
      distinct(this: any) { return this },
      where(this: any, ...args: any[]) {
        this._ops.wheres.push(normalizeWhereArgs(args))
        return this
      },
      whereRef(this: any, left: any, op: any, right: any) {
        this._ops.wheres.push(['ref', left, op, right])
        return this
      },
      leftJoin(this: any, spec: any, fn: Function) { recordJoin(this._ops, 'left', spec, fn); return this },
      innerJoin(this: any, spec: any, fn: Function) { recordJoin(this._ops, 'inner', spec, fn); return this },
      groupBy(this: any, arg: any) {
        if (Array.isArray(arg)) this._ops.groups.push(...arg)
        else this._ops.groups.push(arg)
        return this
      },
      having(this: any) { return this },
      orderBy(this: any, col: any, dir?: any) { this._ops.orderBys.push([col, dir]); return this },
      limit(this: any, n: number) { this._ops.limits = n; return this },
      offset(this: any, n: number) { this._ops.offsets = n; return this },
      clearSelect(this: any) {
        const nextOps = { ...this._ops, selects: [] }
        return makeBuilder(nextOps, false)
      },
      clearOrderBy(this: any) {
        const nextOps = { ...this._ops, orderBys: [] }
        return makeBuilder(nextOps, false)
      },
      clearGroupBy(this: any) {
        const nextOps = { ...this._ops, groups: [] }
        return makeBuilder(nextOps, false)
      },
      as(this: any, alias: string) { this._ops.alias = alias; return this },
      async execute(this: any) { return cloneRows(data[this._ops.table]) },
      async executeTakeFirst(this: any) {
        const localOps = this._ops
        if (localOps.table === 'information_schema.columns') {
          const infoRows = data['information_schema.columns']
          if (!Array.isArray(infoRows)) return extractEqValue(localOps.wheres, 'column_name') === 'tenant_id' ? { column_name: 'tenant_id' } : undefined
          const targetTable = extractEqValue(localOps.wheres, 'table_name')
          const targetColumn = extractEqValue(localOps.wheres, 'column_name')
          return infoRows.find((row: any) =>
            (!targetTable || row.table_name === targetTable) &&
            (!targetColumn || row.column_name === targetColumn)
          )
        }
        if (localOps.table === 'information_schema.tables') {
          const infoRows = data['information_schema.tables']
          if (!Array.isArray(infoRows)) return undefined
          const targetTable = extractEqValue(localOps.wheres, 'table_name')
          return infoRows.find((row: any) => !targetTable || row.table_name === targetTable)
        }
        if (localOps.selects.some((s: any) => s && typeof s === 'object' && (s.__isCount || String(s?.alias || '') === 'count'))) {
          // An aggregate over a recorded subquery (the capped-count probe) counts
          // the subquery's source rows bounded by its LIMIT, mirroring Postgres.
          if (localOps.subquery) {
            const sourceRows = (data[localOps.subquery.table] || []).length
            const innerLimit = localOps.subquery.limits
            return { count: String(innerLimit ? Math.min(sourceRows, innerLimit) : sourceRows) }
          }
          return { count: String((data[localOps.table] || []).length) }
        }
        const rows = data[localOps.table] || []
        if (rows.length === 0) return { count: '0' }
        return rows[0]
      },
    }
    if (record) calls.push(b)
    return b
  }

  function builderFor(tableArg: any): any {
    if (tableArg && typeof tableArg === 'object' && tableArg._ops) {
      // selectFrom(subquery.as(alias)) — the capped-count probe shape.
      const ops = {
        table: '__subquery__',
        alias: tableArg._ops.alias ?? null,
        subquery: tableArg._ops,
        wheres: [] as any[],
        joins: [] as any[],
        selects: [] as any[],
        orderBys: [] as any[],
        groups: [] as any[],
        limits: 0,
        offsets: 0,
      }
      return makeBuilder(ops, true)
    }
    const parsed = parseTableSpec(tableArg)
    const ops = {
      table: parsed.table,
      alias: parsed.alias,
      wheres: [] as any[],
      joins: [] as any[],
      selects: [] as any[],
      orderBys: [] as any[],
      groups: [] as any[],
      limits: 0,
      offsets: 0,
    }
    return makeBuilder(ops, true)
  }

  function extractEqValue(wheres: any[], column: string): any {
    for (const entry of wheres) {
      if (!Array.isArray(entry)) continue
      if (entry[0] === column && entry[1] === '=') return entry[2]
    }
    return undefined
  }

  const db: any = {
    selectFrom(spec: any) { return builderFor(spec) },
  }
  db._calls = calls
  return db
}

// Selects are recorded verbatim, so a plain column arrives as a string while an
// aggregated cf projection arrives as Kysely's aliased raw builder.
function selectAliases(call: any): string[] {
  return call._ops.selects.map((s: any) => (typeof s === 'string' ? s : String(s?.alias ?? '')))
}

describe('BasicQueryEngine (Kysely)', () => {
  test('pluralizes entity names ending with y correctly', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('customers:customer_entity', { tenantId: 't1' })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
  })

  test('includeCustomFields true discovers keys and allows sort on cf:*; joins extensions', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const res = await engine.query('auth:user', {
      includeCustomFields: true,
      fields: ['id','email','cf:vip'],
      sort: [{ field: 'cf:vip', dir: SortDir.Asc }],
      includeExtensions: true,
      organizationId: '1',
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    expect(res).toMatchObject({ page: 1, pageSize: 10, total: 0, items: [] })
    const defsCall = fakeDb._calls.find((b: any) => b._ops.table === 'custom_field_defs')
    expect(defsCall).toBeTruthy()
    // Tenant filter (OR tenant_id is null) is expressed as an OR expression in Kysely
    const hasEntityFilter = defsCall._ops.wheres.some((w: any) =>
      Array.isArray(w) && w[0] === 'entity_id' && w[1] === 'in'
    )
    expect(hasEntityFilter).toBe(true)
    const hasTenantFilter = defsCall._ops.wheres.some((w: any) => {
      if (!Array.isArray(w)) return false
      const [kind, parts] = w
      if (kind !== 'or' || !Array.isArray(parts)) return false
      return parts.some((part: any) => part?.column === 'tenant_id' && part?.op === '=')
    })
    expect(hasTenantFilter).toBe(true)
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'users')
    // The sort rides its own dedicated `__sort` alias, not the jsonb projection
    // alias `cf_vip` — see the dedicated-alias test above (#5674).
    const hasCfOrder = baseCall._ops.orderBys.some((o: any) => {
      const expr = o[0]
      return typeof expr?.toOperationNode === 'function'
        && JSON.stringify(expr.toOperationNode()).includes('cf_vip__sort')
    })
    expect(hasCfOrder).toBe(true)
    const hasExtJoin = baseCall._ops.joins.length > 0
    expect(hasExtJoin).toBe(true)
  })

  test('a cf sort alone projects and joins the key it orders by', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('auth:user', {
      fields: ['id', 'email'],
      sort: [{ field: 'cf:vip', dir: SortDir.Asc }],
      organizationId: '1',
      tenantId: 't1',
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'users')
    // The sort rides its own dedicated scalar alias, never the jsonb projection
    // alias — ordering by `to_jsonb(...)` compares arrays after every scalar
    // string regardless of contents (#5674). Trailing entry is the stable `id`
    // tiebreak appended when the sort didn't already end on `id`.
    expect(baseCall._ops.orderBys).toHaveLength(2)
    const [sortExpr] = baseCall._ops.orderBys[0]
    expect(JSON.stringify(sortExpr.toOperationNode())).toContain('cf_vip__sort')
    expect(baseCall._ops.orderBys[1]).toEqual(['users.id', 'asc'])
    // Ordering by an alias the query never selected is a Postgres 42703, so the
    // sort has to bring its own projection and joins along (#5521).
    expect(selectAliases(baseCall)).toContain('cf_vip__sort')
    expect(baseCall._ops.joins.length).toBeGreaterThan(0)
  })

  test('a numeric-kind cf sort casts to numeric instead of ordering as text (#5674)', async () => {
    const fakeDb = createFakeKysely({
      custom_field_defs: [
        { key: 'rank', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'float' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('auth:user', {
      fields: ['id', 'email'],
      sort: [{ field: 'cf:rank', dir: SortDir.Asc }],
      organizationId: '1',
      tenantId: 't1',
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'users')
    // The cast lives on the dedicated sort projection, not the ORDER BY clause,
    // which just references that projection's alias by name.
    const sortSelect = baseCall._ops.selects.find((s: any) => String(s?.alias ?? '') === 'cf_rank__sort')
    expect(sortSelect).toBeTruthy()
    const serialized = JSON.stringify(sortSelect.toOperationNode())
    expect(serialized).toContain('::numeric')
    expect(serialized).toContain('value_float')
    expect(baseCall._ops.orderBys).toHaveLength(2)
    const [orderExpr] = baseCall._ops.orderBys[0]
    expect(JSON.stringify(orderExpr.toOperationNode())).toContain('NULLS LAST')
    expect(baseCall._ops.orderBys[1]).toEqual(['users.id', 'asc'])
  })

  test('an encrypted base sort combined with a cf: sort still orders by the cf value, and the __sort alias never leaks into returned rows (#5674)', async () => {
    const fakeDb = createFakeKysely({
      users: [
        // '1' and '2' decrypt to the same email — only the cf:vip tiebreak can
        // put them in the right relative order. '3' decrypts to a later email
        // so it sorts last regardless of its cf:vip value.
        { id: '1', tenant_id: 't1', organization_id: 'org1', email: 'cipher-1', cf_vip__sort: 'b' },
        { id: '2', tenant_id: 't1', organization_id: 'org1', email: 'cipher-2', cf_vip__sort: 'a' },
        { id: '3', tenant_id: 't1', organization_id: 'org1', email: 'cipher-3', cf_vip__sort: 'z' },
      ],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id' },
        { table_name: 'users', column_name: 'tenant_id' },
        { table_name: 'users', column_name: 'organization_id' },
        { table_name: 'users', column_name: 'deleted_at' },
        { table_name: 'users', column_name: 'email' },
      ],
    })
    const emailById: Record<string, string> = {
      '1': 'dup@example.com',
      '2': 'dup@example.com',
      '3': 'zzz@example.com',
    }
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['email'],
        decryptEntityPayload: async (_entityId, payload) => ({
          email: emailById[String(payload.id)],
        }),
      }),
    )

    const result = await engine.query('auth:user', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'email'],
      sort: [{ field: 'email', dir: SortDir.Asc }, { field: 'cf:vip', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 3 },
    })

    // Before the fix, `sortRowsInMemory` read `cf:vip` through candidates that
    // never included the dedicated `cf_vip__sort` projection alias, so the value
    // came back `undefined` and the cf: sort silently dropped out of the
    // ordering — '1' and '2' would then only tie-break by `id`.
    expect(result.items.map((item: any) => item.id)).toEqual(['2', '1', '3'])
    // The synthetic sort alias is internal-only — it must never leak into a
    // returned row as a phantom custom field `vip__sort` (#5674 review).
    for (const item of result.items) {
      expect(item).not.toHaveProperty('cf_vip__sort')
    }
  })

  test('a cf sort that resolves to no definition is dropped, not ordered by', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('auth:user', {
      fields: ['id', 'email'],
      sort: [{ field: 'cf:no_such_key', dir: SortDir.Asc }],
      organizationId: '1',
      tenantId: 't1',
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'users')
    // Dropping an unresolvable sort is what the base-column branch already does;
    // the alternative here was an ORDER BY over a column that is never selected.
    // No cf sort survived, so there is nothing to tiebreak either.
    expect(baseCall._ops.orderBys).toEqual([])
    expect(selectAliases(baseCall)).not.toContain('cf_no_such_key__sort')
  })

  test('customFieldSources join additional profiles for custom fields', async () => {
    const fakeDb = createFakeKysely({
      custom_field_defs: [
        { key: 'birthday', entity_id: 'customers:customer_person_profile', is_active: true, config_json: JSON.stringify({ listVisible: true }), kind: 'text' },
        { key: 'sector', entity_id: 'customers:customer_company_profile', is_active: true, config_json: JSON.stringify({ listVisible: true }), kind: 'select' },
      ],
      custom_field_values: [],
      customer_entities: [],
      customer_people: [],
      customer_companies: [],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      includeCustomFields: ['birthday', 'sector'],
      fields: ['id', 'cf:birthday', 'cf:sector'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people',
          alias: 'person_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'entity_id' },
        },
        {
          entityId: 'customers:customer_company_profile',
          table: 'customer_companies',
          alias: 'company_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      page: { page: 1, pageSize: 10 },
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
    const joinAliases = baseCall._ops.joins.map((j: any) => Object.keys(j.aliasObj)[0])
    expect(joinAliases).toEqual(expect.arrayContaining([
      'person_profile',
      'company_profile',
      'cfd_person_profile_birthday',
      'cfv_person_profile_birthday',
      'cfd_company_profile_sector',
      'cfv_company_profile_sector',
    ]))
    const personProfileJoin = baseCall._ops.joins.find((j: any) => j.aliasObj.person_profile)
    expect(personProfileJoin?.conditions.some((c: any) => c.args?.[0] === 'person_profile.entity_id' && c.args?.[2] === 'customer_entities.id')).toBe(true)
    const companyProfileJoin = baseCall._ops.joins.find((j: any) => j.aliasObj.company_profile)
    expect(companyProfileJoin?.conditions.some((c: any) => c.args?.[0] === 'company_profile.entity_id' && c.args?.[2] === 'customer_entities.id')).toBe(true)
    // cfv joins use onRef(`${valAlias}.record_id`, '=', recordIdExpr) where recordIdExpr is a sql template referencing person_profile.id
    const cfvPersonJoin = baseCall._ops.joins.find((j: any) => j.aliasObj.cfv_person_profile_birthday)
    expect(cfvPersonJoin).toBeTruthy()
    expect(cfvPersonJoin.conditions.some((c: any) => c.args?.[0] === 'cfv_person_profile_birthday.record_id')).toBe(true)
    const cfvCompanyJoin = baseCall._ops.joins.find((j: any) => j.aliasObj.cfv_company_profile_sector)
    expect(cfvCompanyJoin).toBeTruthy()
    expect(cfvCompanyJoin.conditions.some((c: any) => c.args?.[0] === 'cfv_company_profile_sector.record_id')).toBe(true)
    const defsInFilter = fakeDb._calls
      .filter((b: any) => b._ops.table === 'custom_field_defs')
      .flatMap((b: any) => b._ops.wheres)
      .find((w: any) => Array.isArray(w) && w[0] === 'entity_id' && w[1] === 'in')
    expect(defsInFilter).toBeTruthy()
    const entityTargets = defsInFilter?.[2] || []
    expect(entityTargets).toEqual(expect.arrayContaining([
      'customers:customer_entity',
      'customers:customer_person_profile',
      'customers:customer_company_profile',
    ]))
  })

  test('customFieldSources aliases support object equality filters', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [],
      customer_people: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_people', column_name: 'id' },
        { table_name: 'customer_people', column_name: 'tenant_id' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      filters: {
        'person_profile.id': { $eq: 'profile-1' },
      },
      page: { page: 1, pageSize: 10 },
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
    const existsFilter = baseCall._ops.wheres.find((w: any) => Array.isArray(w) && w[0] === 'exists')
    expect(existsFilter).toBeTruthy()
    const subQuery = existsFilter[1]
    expect(subQuery?._ops?.table).toBe('customer_people')
    const hasEqualityFilter = Array.isArray(subQuery?._ops?.wheres)
      ? subQuery._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'person_profile.id' && w[1] === '=' && w[2] === 'profile-1')
      : false
    expect(hasEqualityFilter).toBe(true)
  })

  test('customFieldSources equality filters stay exact when search tokens are available', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [],
      customer_people: [],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_people', column_name: 'id' },
        { table_name: 'customer_people', column_name: 'tenant_id' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      filters: {
        'person_profile.id': { $eq: 'profile-1' },
      },
      page: { page: 1, pageSize: 10 },
    })

    // When search tokens are available, equality filters on joined fields should stay exact
    // (not use tokenized matching) and route through EXISTS subquery
    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
    // The join subquery that the parent whereExists wraps MUST still target customer_people
    const existsFilter = baseCall._ops.wheres.find((w: any) => Array.isArray(w) && w[0] === 'exists')
    expect(existsFilter).toBeTruthy()
    expect(existsFilter[1]?._ops?.table).toBe('customer_people')
  })

  test('customFieldSources equality filters stay exact when search is disabled', async () => {
    // This is the baseline row-set invariant: when the search-tokens table is
    // absent (searchEnabled=false), $eq must route through the exact EXISTS
    // subquery path, producing the pre-change `person_profile.id = 'profile-1'`
    // filter — not the tokenized OR across search-tokens columns.
    const fakeDb = createFakeKysely({
      customer_entities: [],
      customer_people: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_people', column_name: 'id' },
        { table_name: 'customer_people', column_name: 'tenant_id' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      filters: {
        'person_profile.id': { $eq: 'profile-1' },
      },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
    const existsFilter = baseCall._ops.wheres.find((w: any) => Array.isArray(w) && w[0] === 'exists')
    expect(existsFilter).toBeTruthy()
    const subQuery = existsFilter[1]
    expect(subQuery?._ops?.table).toBe('customer_people')
    const hasEqualityFilter = Array.isArray(subQuery?._ops?.wheres)
      ? subQuery._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'person_profile.id' && w[1] === '=' && w[2] === 'profile-1')
      : false
    expect(hasEqualityFilter).toBe(true)
  })

  test('uses search tokens for index document fields on base entities', async () => {
    const fakeDb = createFakeKysely({
      todos: [],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('example:todo', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id'],
      filters: {
        search_text: { $ilike: '%avision%' },
      },
      page: { page: 1, pageSize: 10 },
    })

    const calls = fakeDb._calls as Array<{ _ops: { table: string; wheres: unknown[][] } }>
    const tableProbe = calls.find((call) =>
      call._ops.table === 'information_schema.tables' &&
      call._ops.wheres.some((where) => where[0] === 'table_name' && where[2] === 'search_tokens'))
    expect(tableProbe).toBeTruthy()
    const tokenProbe = calls.find((call) =>
      call._ops.table === 'search_tokens' &&
      call._ops.wheres.some((where) => where[0] === 'entity_type' && where[2] === 'example:todo'))
    expect(tokenProbe).toBeTruthy()
    expect(applySearchTokensSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entity: 'example:todo',
        field: 'search_text',
        recordIdColumn: 'todos.id',
      }),
    )
  })

  test('bypasses search-token filtering when automatic scope is explicitly disabled', async () => {
    const fakeDb = createFakeKysely({
      todos: [],
      'information_schema.tables': [
        { table_name: 'search_tokens' },
      ],
      'information_schema.columns': [
        { table_name: 'todos', column_name: 'search_text' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('example:todo', {
      tenantId: 't1',
      fields: ['id'],
      omitAutomaticTenantOrgScope: true,
      filters: {
        search_text: { $ilike: '%avision%' },
      },
      page: { page: 1, pageSize: 10 },
    })

    const calls = fakeDb._calls as Array<{ _ops: { table: string } }>
    expect(calls.some((call) => call._ops.table === 'search_tokens')).toBe(false)
    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    const baseCall = fakeDb._calls.find((builder: any) => builder._ops.table === 'todos')
    expect(baseCall?._ops.wheres).toContainEqual(['todos.search_text', 'ilike', '%avision%'])
  })

  test('join filters use whereExists with configured alias', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [],
      customer_tag_assignments: [],
      'information_schema.columns': [
        { table_name: 'customer_tag_assignments', column_name: 'tag_id' },
        { table_name: 'customer_tag_assignments', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
      ],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      joins: [
        {
          alias: 'tag_assignments',
          table: 'customer_tag_assignments',
          from: { field: 'id' },
          to: { field: 'entity_id' },
          type: 'left',
        },
      ],
      filters: {
        'tag_assignments.tag_id': { $in: ['tag-1', 'tag-2'] },
      },
      page: { page: 1, pageSize: 10 },
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    expect(baseCall).toBeTruthy()
    const existsFilter = baseCall._ops.wheres.find((w: any) => Array.isArray(w) && w[0] === 'exists')
    expect(existsFilter).toBeTruthy()
    const subQuery = existsFilter[1]
    expect(subQuery?._ops?.table).toBe('customer_tag_assignments')
    const hasInFilter = Array.isArray(subQuery?._ops?.wheres)
      ? subQuery._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'tag_assignments.tag_id' && w[1] === 'in')
      : false
    expect(hasInFilter).toBe(true)
  })

  describe('sort by a joined column (#11788)', () => {
    const customerJoin = {
      alias: 'customer',
      table: 'customer_entities',
      from: { field: 'customer_entity_id' },
      to: { field: 'id' },
    }
    const fixture = () => createFakeKysely({
      sales_orders: [],
      customer_entities: [],
      'information_schema.columns': [
        { table_name: 'sales_orders', column_name: 'tenant_id' },
        { table_name: 'sales_orders', column_name: 'placed_at' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const sortValueSubquery = (fakeDb: any) => fakeDb._calls.find((call: any) => (
      call._ops.table === 'customer_entities'
      && call._ops.selects.some((select: any) => select?.alias === 'sort_value')
    ))
    const orderedBaseCall = (fakeDb: any) => fakeDb._calls.find((call: any) => (
      call._ops.table === 'sales_orders' && call._ops.orderBys.length > 0
    ))

    test('orders by a tenant-scoped subquery on a to-one join', async () => {
      const fakeDb = fixture()
      const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
      await engine.query('sales:sales_order', {
        tenantId: 't1',
        fields: ['id'],
        joins: [{ ...customerJoin, cardinality: 'one' }],
        sort: [{ field: 'customer.display_name', dir: SortDir.Desc }],
        page: { page: 1, pageSize: 10 },
      })

      const subquery = sortValueSubquery(fakeDb)
      expect(subquery?._ops.alias).toBe('customer')
      expect(subquery._ops.wheres).toContainEqual(['customer.tenant_id', '=', 't1'])
      expect(subquery._ops.wheres).toContainEqual(['ref', 'customer.id', '=', 'sales_orders.customer_entity_id'])
      expect(subquery._ops.limits).toBe(1)
      const baseCall = orderedBaseCall(fakeDb)
      expect(baseCall._ops.joins).toEqual([])
      expect(baseCall._ops.orderBys).toHaveLength(2)
      expect(baseCall._ops.orderBys[0][1]).toBe('desc')
      expect(baseCall._ops.orderBys[1]).toEqual(['sales_orders.id', 'asc'])
    })

    test('skips the sort when the join is not declared to-one', async () => {
      const fakeDb = fixture()
      const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
      await engine.query('sales:sales_order', {
        tenantId: 't1',
        fields: ['id'],
        joins: [customerJoin],
        sort: [{ field: 'customer.display_name', dir: SortDir.Desc }, { field: 'placed_at', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
      })

      expect(sortValueSubquery(fakeDb)).toBeUndefined()
      expect(orderedBaseCall(fakeDb)._ops.orderBys).toEqual([
        ['sales_orders.placed_at', 'asc'],
        ['sales_orders.id', 'asc'],
      ])
    })

    test('projects the joined value for the in-memory sort behind an encrypted base sort', async () => {
      const fakeDb = createFakeKysely({
        // `customer.display_name` stands for the subquery the candidate scan selects.
        users: [
          { id: '1', tenant_id: 't1', email: 'cipher-1', 'customer.display_name': 'b' },
          { id: '2', tenant_id: 't1', email: 'cipher-2', 'customer.display_name': 'a' },
          { id: '3', tenant_id: 't1', email: 'cipher-3', 'customer.display_name': 'a' },
        ],
        'information_schema.columns': [
          { table_name: 'users', column_name: 'id' },
          { table_name: 'users', column_name: 'tenant_id' },
          { table_name: 'users', column_name: 'email' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
      })
      const emailById: Record<string, string> = { '1': 'dup@example.com', '2': 'dup@example.com', '3': 'zzz@example.com' }
      const engine = new BasicQueryEngine(
        {} as any,
        () => fakeDb as any,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => ['email'],
          decryptEntityPayload: async (_entityId, payload) => ({ email: emailById[String(payload.id)] }),
        }),
      )

      const result = await engine.query('auth:user', {
        tenantId: 't1',
        fields: ['id', 'email'],
        joins: [{ ...customerJoin, cardinality: 'one' }],
        sort: [{ field: 'email', dir: SortDir.Asc }, { field: 'customer.display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 3 },
      })

      expect(result.items.map((item: any) => item.id)).toEqual(['2', '1', '3'])
      const candidateScan = fakeDb._calls.find((call: any) => (
        call._ops.table === 'users' && call._ops.selects.some((select: any) => select?.alias === 'customer.display_name')
      ))
      expect(candidateScan).toBeDefined()
    })
  })

  test('exposes resolved customFieldDefinitions when includeCustomFields is true (issue #2133)', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const options = {
      includeCustomFields: true,
      fields: ['id'],
      organizationId: '1',
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    }
    const res = await engine.query('auth:user', options)
    expect(res.customFieldDefinitions).toBeDefined()
    expect(res.customFieldDefinitions!.entityIds).toEqual(['auth:user'])
    expect(res.customFieldDefinitions!.tenantId).toBe('t1')
    expect(res.customFieldDefinitions!.organizationIds).toEqual(['1'])
    expect(Array.from(res.customFieldDefinitions!.index.keys()).sort()).toEqual(['industry', 'vip'])

    const continuation = await queryExportContinuation(engine, 'auth:user', { ...options, page: { page: 2, pageSize: 10 } })
    expect(continuation).not.toHaveProperty('total')
    expect(continuation.customFieldDefinitions).toEqual(res.customFieldDefinitions)
  })

  test.each([
    ['first page', { page: { page: 1, pageSize: 10 } }],
    ['query extensions', { extensions: { userId: 'test-user' } }],
    ['caller-owned scope', { omitAutomaticTenantOrgScope: true }],
  ] satisfies Array<[string, Partial<QueryOptions>]>)('retains public totals for %s', async (_name, overrides) => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const opts: QueryOptions = { tenantId: 't1', page: { page: 2, pageSize: 10 }, ...overrides }
    expect(await queryExportContinuation(engine, 'auth:user', opts)).toEqual(await engine.query('auth:user', opts))
  })

  test('keeps the public query receiver for a proxy of a built-in engine', async () => {
    const targetDb = createFakeKysely({ users: [{ id: 'target' }] })
    const scopedDb = createFakeKysely({ users: [{ id: 'scoped' }] })
    const engine = new BasicQueryEngine({} as any, () => targetDb)
    let queriedReceiver: unknown
    const proxy = new Proxy(engine, {
      get(target, property, receiver) {
        if (property === 'getDbFn') {
          queriedReceiver = receiver
          return () => scopedDb
        }
        return Reflect.get(target, property, receiver)
      },
    })
    expect(proxy.query).toBe(engine.query)

    const result = await queryExportContinuation(proxy, 'auth:user', {
      tenantId: 't1',
      fields: ['id'],
      page: { page: 2, pageSize: 1 },
    })

    expect(queriedReceiver).toBe(proxy)
    expect(result).toEqual({ items: [{ id: 'scoped' }], page: 2, pageSize: 1, total: 1 })
  })

  test('queries a facade that hides internal engine properties without reflecting on it', async () => {
    const fakeDb = createFakeKysely({ users: [{ id: 'visible' }] })
    const engine = new BasicQueryEngine({} as any, () => fakeDb)
    const query = jest.fn(engine.query.bind(engine))
    const getOwnPropertyDescriptor = jest.fn((target: BasicQueryEngine, property: PropertyKey) =>
      typeof property === 'symbol' ? undefined : Reflect.getOwnPropertyDescriptor(target, property),
    )
    const facade = new Proxy(engine, {
      get: (target, property, receiver) => property === 'query' ? query : Reflect.get(target, property, receiver),
      getOwnPropertyDescriptor,
    })
    const opts = { tenantId: 't1', fields: ['id'], page: { page: 2, pageSize: 1 } }

    const expected = await facade.query('auth:user', opts)
    expect(expected).toEqual({ items: [{ id: 'visible' }], page: 2, pageSize: 1, total: 1 })
    expect(await queryExportContinuation(facade, 'auth:user', opts)).toEqual(expected)
    expect(query).toHaveBeenCalledTimes(2)
    expect(getOwnPropertyDescriptor).not.toHaveBeenCalled()
  })

  test('keeps a replacement query on a registered built-in engine', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb)
    const expected = { items: [], page: 2, pageSize: 1, total: 99 }
    const query = jest.spyOn(engine, 'query').mockResolvedValue(expected)
    const opts = { tenantId: 't1', page: { page: 2, pageSize: 1 } }

    expect(await queryExportContinuation(engine, 'auth:user', opts)).toEqual(expected)
    expect(query).toHaveBeenCalledWith('auth:user', opts)
  })

  test('keeps a prototype decorator installed before Basic engine construction', async () => {
    const nativeQuery = BasicQueryEngine.prototype.query
    const decorator = jest.spyOn(BasicQueryEngine.prototype, 'query').mockImplementation(
      async function (this: BasicQueryEngine, entity, options) {
        const result = await nativeQuery.call(this, entity, options)
        return { ...result, total: result.total + 100 }
      },
    )
    try {
      const fakeDb = createFakeKysely({ users: [{ id: 'visible' }] })
      const engine = new BasicQueryEngine({} as any, () => fakeDb)
      const opts = { tenantId: 't1', fields: ['id'], page: { page: 2, pageSize: 1 } }

      expect(await queryExportContinuation(engine, 'auth:user', opts)).toEqual({
        items: [{ id: 'visible' }], page: 2, pageSize: 1, total: 101,
      })
      expect(decorator).toHaveBeenCalledWith('auth:user', opts)
      expect(decorator.mock.contexts[0]).toBe(engine)
    } finally {
      decorator.mockRestore()
    }
  })

  test('reads a built-in continuation across copies of the shared module', async () => {
    const fakeDb = createFakeKysely({ users: [{ id: 'visible' }] })
    const engine = new BasicQueryEngine({} as any, () => fakeDb)
    const opts = { tenantId: 't1', fields: ['id'], page: { page: 2, pageSize: 1 } }

    await jest.isolateModulesAsync(async () => {
      const duplicate = await import('../export-continuation')
      expect(duplicate.queryExportContinuation).not.toBe(queryExportContinuation)
      const result = await duplicate.queryExportContinuation(engine, 'auth:user', opts)
      expect(result).toMatchObject({ items: [{ id: 'visible' }] })
      expect(result).not.toHaveProperty('total')
    })
  })

  test('exposed customFieldDefinitions index drops soft-deleted and foreign-org defs', async () => {
    const fakeDb = createFakeKysely({
      custom_field_defs: [
        { key: 'kept', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'text', organization_id: null, tenant_id: 't1', updated_at: null, deleted_at: null },
        { key: 'foreign', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'text', organization_id: 'other-org', tenant_id: 't1', updated_at: null, deleted_at: null },
        { key: 'gone', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'text', organization_id: null, tenant_id: 't1', updated_at: null, deleted_at: '2026-01-01T00:00:00.000Z' },
      ],
      custom_field_values: [],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const res = await engine.query('auth:user', {
      includeCustomFields: true,
      fields: ['id'],
      organizationId: 'allowed-org',
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    expect(Array.from(res.customFieldDefinitions!.index.keys())).toEqual(['kept'])
  })

  test('customFieldDefinitions entityIds include base entity plus custom field sources', async () => {
    const fakeDb = createFakeKysely({
      custom_field_defs: [
        { key: 'birthday', entity_id: 'customers:customer_person_profile', is_active: true, config_json: '{}', kind: 'text', organization_id: null, tenant_id: 't1', updated_at: null, deleted_at: null },
      ],
      custom_field_values: [],
      customer_entities: [],
      customer_people: [],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const res = await engine.query('customers:customer_entity', {
      tenantId: 't1',
      includeCustomFields: true,
      fields: ['id'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people',
          alias: 'person_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      page: { page: 1, pageSize: 10 },
    })
    expect(res.customFieldDefinitions!.entityIds.sort()).toEqual([
      'customers:customer_entity',
      'customers:customer_person_profile',
    ])
  })

  test('does not expose customFieldDefinitions when includeCustomFields is a key list', async () => {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    const res = await engine.query('auth:user', {
      includeCustomFields: ['vip'],
      fields: ['id', 'cf:vip'],
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    expect(res.customFieldDefinitions).toBeUndefined()
  })

  test('sorts encrypted base fields after decryption before pagination', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
        { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
        { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
        { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
        { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
      ],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const namesById: Record<string, string> = {
      '1': 'Alice',
      '2': 'Bob',
      '3': 'Charlie',
      '4': 'Dave',
      '5': 'Eve',
    }
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async (_entityId, payload) => ({
          display_name: namesById[String(payload.id)],
        }),
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 2 },
    })

    expect(result.items.map((item: any) => item.display_name)).toEqual(['Charlie', 'Dave'])
    const baseCalls = fakeDb._calls.filter((call: any) => call._ops.table === 'customer_entities')
    expect(baseCalls.length).toBe(3)
    // qFull ('full' projection) is built first (used for phase 2), then the
    // 'count' projection (the bounded count probe), then 'sortKeys' (phase 1).
    const [phase2Call, , phase1Call] = baseCalls
    // Phase 1 (slim id+sort-column scan): no SQL order/limit — the full candidate
    // set is fetched, decrypted, and sorted in memory.
    expect(phase1Call._ops.orderBys).toEqual([])
    expect(phase1Call._ops.limits).toBe(0)
    // Phase 2 (full-row fetch for the page's ids): filtered by `id in [...]`, no
    // SQL order/limit needed since the id list already bounds it to the page.
    expect(phase2Call._ops.orderBys).toEqual([])
    expect(phase2Call._ops.limits).toBe(0)
    expect(phase2Call._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'customer_entities.id' && w[1] === 'in')).toBe(true)
  })

  test('sorts encrypted base fields in all-organization scope', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
        { id: '2', tenant_id: 't1', organization_id: 'org2', display_name: 'cipher-a' },
        { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
      ],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const namesById: Record<string, string> = {
      '1': 'Combocompany',
      '2': 'Aardvark Solutions',
      '3': 'Beta Corp',
    }
    const orgById: Record<string, string> = {
      '1': 'org1',
      '2': 'org2',
      '3': 'org1',
    }
    const encryptedFieldLookups: Array<string | null | undefined> = []
    const decryptScopes: Array<string | null> = []
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async (_entityId, _tenantId, organizationId) => {
          encryptedFieldLookups.push(organizationId)
          return organizationId == null ? ['display_name'] : []
        },
        decryptEntityPayload: async (_entityId, payload, _tenantId, organizationId) => {
          decryptScopes.push(organizationId ?? null)
          const id = String(payload.id)
          return organizationId === orgById[id] ? { display_name: namesById[id] } : {}
        },
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationIds: ['org1', 'org2'],
      fields: ['id', 'display_name', 'organization_id'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 3 },
    })

    expect(encryptedFieldLookups).toEqual([null])
    expect(decryptScopes.slice(0, 3)).toEqual(['org1', 'org2', 'org1'])
    expect(decryptScopes).toEqual(expect.arrayContaining(['org1', 'org2']))
    expect(result.items.map((item: any) => item.display_name)).toEqual([
      'Aardvark Solutions',
      'Beta Corp',
      'Combocompany',
    ])
    const baseCalls = fakeDb._calls.filter((call: any) => call._ops.table === 'customer_entities')
    const [phase2Call, phase1Call] = baseCalls
    expect(phase1Call._ops.orderBys).toEqual([])
    expect(phase2Call._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'customer_entities.id' && w[1] === 'in')).toBe(true)
  })

  test('paginates encrypted-sorted results correctly on page 1 and the tail page', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
        { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
        { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
        { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
        { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
      ],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const namesById: Record<string, string> = {
      '1': 'Alice', '2': 'Bob', '3': 'Charlie', '4': 'Dave', '5': 'Eve',
    }
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async (_entityId, payload) => ({
          display_name: namesById[String(payload.id)],
        }),
      }),
    )

    const page1 = await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })
    expect(page1.items.map((item: any) => item.display_name)).toEqual(['Alice', 'Bob'])

    const page3 = await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 3, pageSize: 2 },
    })
    expect(page3.items.map((item: any) => item.display_name)).toEqual(['Eve'])
  })

  test('preserves encrypted sort order and page boundaries with real decryption in a request scope (#11486)', async () => {
    const dek = generateDek()
    const seal = (value: string | null) => (value == null ? null : encryptWithAesGcm(value, dek).value)
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: seal('Item 10') },
        { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: seal('alpha') },
        { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: seal('Alpha') },
        { id: '6', tenant_id: 't1', organization_id: 'org1', display_name: seal(null) },
        { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: seal('Item 2') },
        { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: seal('beta') },
      ],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const policyEm = {
      execute: jest.fn(async () => [
        {
          entity_id: 'customers:customer_entity',
          tenant_id: 't1',
          organization_id: null,
          fields_json: [{ field: 'display_name' }, { field: 'primary_email' }],
        },
      ]),
    }
    const encryptionService = new TenantDataEncryptionService(policyEm as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: dek, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
      },
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any, () => encryptionService)

    const pagesAsc = await runInOwnedRequestScope(async () => {
      const p1 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      const p2 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 2, pageSize: 2 },
      })
      const p3 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 3, pageSize: 2 },
      })
      return [p1, p2, p3].map((p) => p.items.map((row: any) => ({ id: row.id, display_name: row.display_name })))
    })

    // Case-insensitive base collation ('Alpha' ties 'alpha' broken by id), numeric ('Item 2' < 'Item 10'), nulls last.
    expect(pagesAsc).toEqual([
      [{ id: '1', display_name: 'Alpha' }, { id: '2', display_name: 'alpha' }],
      [{ id: '3', display_name: 'beta' }, { id: '4', display_name: 'Item 2' }],
      [{ id: '5', display_name: 'Item 10' }, { id: '6', display_name: null }],
    ])

    const pagesDesc = await runInOwnedRequestScope(async () => {
      const p1 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Desc }],
        page: { page: 1, pageSize: 3 },
      })
      const p2 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Desc }],
        page: { page: 2, pageSize: 3 },
      })
      return [p1, p2].map((p) => p.items.map((row: any) => ({ id: row.id, display_name: row.display_name })))
    })
    // Postgres DESC puts NULLS FIRST; ties still break by id ASC.
    expect(pagesDesc).toEqual([
      [
        { id: '6', display_name: null },
        { id: '5', display_name: 'Item 10' },
        { id: '4', display_name: 'Item 2' },
      ],
      [
        { id: '3', display_name: 'beta' },
        { id: '1', display_name: 'Alpha' },
        { id: '2', display_name: 'alpha' },
      ],
    ])
  })

  test('phase-1 encrypted sort uses createFieldDecryptor once per scope and top-k selection (#11486)', async () => {
    const dek = generateDek()
    const seal = (value: string) => encryptWithAesGcm(value, dek).value
    const candidateRows = Array.from({ length: 40 }, (_, index) => ({
      id: `id-${String(39 - index).padStart(3, '0')}`,
      tenant_id: 't1',
      organization_id: 'org1',
      display_name: seal(`Name ${String(index % 10).padStart(2, '0')}`),
    }))
    const fakeDb = createFakeKysely({
      customer_entities: candidateRows,
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const policyEm = {
      execute: jest.fn(async () => [
        {
          entity_id: 'customers:customer_entity',
          tenant_id: 't1',
          organization_id: null,
          fields_json: [{ field: 'display_name' }],
        },
      ]),
    }
    const encryptionService = new TenantDataEncryptionService(policyEm as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: dek, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
      },
      isolatedKeyCache: true,
    })
    const origCreateFieldDecryptor = encryptionService.createFieldDecryptor.bind(encryptionService)
    let phase1SyncOpened = 0
    const createFieldDecryptorSpy = jest.spyOn(encryptionService, 'createFieldDecryptor').mockImplementation(
      async (...args) => {
        const decryptor = await origCreateFieldDecryptor(...args)
        return {
          decrypt: (payload: Record<string, unknown>) => {
            const outcome = decryptor.decrypt(payload)
            if (!outcome.needsSlowPath) phase1SyncOpened += 1
            return outcome
          },
        }
      },
    )
    const engine = new BasicQueryEngine(policyEm as any, () => fakeDb as any, () => encryptionService)

    const result = await engine.query<{ id: string; display_name: string }>('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 5 },
    })

    expect(createFieldDecryptorSpy).toHaveBeenCalledTimes(1)
    expect(createFieldDecryptorSpy).toHaveBeenCalledWith('customers:customer_entity', 't1', 'org1')
    expect(phase1SyncOpened).toBe(40)
    expect(result.items.map(({ id, display_name }) => ({ id, display_name }))).toEqual([
      { id: 'id-009', display_name: 'Name 00' },
      { id: 'id-019', display_name: 'Name 00' },
      { id: 'id-029', display_name: 'Name 00' },
      { id: 'id-039', display_name: 'Name 00' },
      { id: 'id-008', display_name: 'Name 01' },
    ])
  })

  test('phase-1 encrypted sort answers EncryptionUnavailableError for a candidate outside the page (#11486)', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: Array.from({ length: 8 }, (_, index) => ({
        id: String(index), tenant_id: 't1', organization_id: 'org1', display_name: `cipher-${index}`,
      })),
      'information_schema.columns': ['id', 'tenant_id', 'organization_id', 'deleted_at', 'display_name']
        .map((column_name) => ({ table_name: 'customer_entities', column_name })),
    })
    const decryptEntityPayload = jest.fn(async (_entityId: unknown, payload: Record<string, unknown>) => ({ display_name: `Name ${payload.id}` }))
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any, () => ({
      isEnabled: () => true,
      getEncryptedFieldNames: async () => ['display_name'],
      decryptEntityPayload,
      createFieldDecryptor: async () => ({
        decrypt: (payload) => {
          if (payload.id === '7') throw new EncryptionUnavailableError()
          return { payload: { display_name: `Name ${payload.id}` }, needsSlowPath: false }
        },
      }),
    }))
    await expect(engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })).rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(decryptEntityPayload).not.toHaveBeenCalled()
  })

  describe('OM_ENCRYPTED_SORT_MAX_ROWS cap', () => {
    const originalEnv = process.env.OM_ENCRYPTED_SORT_MAX_ROWS

    afterEach(() => {
      if (originalEnv === undefined) delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
      else process.env.OM_ENCRYPTED_SORT_MAX_ROWS = originalEnv
    })

    function buildFixture() {
      const fakeDb = createFakeKysely({
        customer_entities: [
          { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
          { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
          { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
          { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
          { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
        ],
        'information_schema.columns': [
          { table_name: 'customer_entities', column_name: 'id' },
          { table_name: 'customer_entities', column_name: 'tenant_id' },
          { table_name: 'customer_entities', column_name: 'organization_id' },
          { table_name: 'customer_entities', column_name: 'deleted_at' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
      })
      const namesById: Record<string, string> = {
        '1': 'Alice', '2': 'Bob', '3': 'Charlie', '4': 'Dave', '5': 'Eve',
      }
      const engine = new BasicQueryEngine(
        {} as any,
        () => fakeDb as any,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => ['display_name'],
          decryptEntityPayload: async (_entityId, payload) => ({
            display_name: namesById[String(payload.id)],
          }),
        }),
      )
      return { fakeDb, engine }
    }

    test('unset: no limit on the phase-1 scan, no warning', async () => {
      delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
      const { fakeDb, engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toBeUndefined()
      const [, , phase1Call] = fakeDb._calls.filter((call: any) => call._ops.table === 'customer_entities')
      expect(phase1Call._ops.limits).toBe(0)
    })

    test('set but not exceeded: no warning, identical results to uncapped', async () => {
      process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '10'
      const { fakeDb, engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toBeUndefined()
      expect(result.items.map((item: any) => item.display_name)).toEqual(['Alice', 'Bob'])
    })

    test('set and exceeded: caps + orders the phase-1 scan and attaches a warning', async () => {
      process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '3'
      const { fakeDb, engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toEqual({
        entity: 'customers:customer_entity',
        sortFields: ['display_name'],
        maxRows: 3,
        totalMatched: 5,
      })
      const [, , phase1Call] = fakeDb._calls.filter((call: any) => call._ops.table === 'customer_entities')
      // cap + 1 probe: truncation is detected from the candidate scan itself,
      // not by comparing against a (possibly capped) total.
      expect(phase1Call._ops.limits).toBe(4)
      expect(phase1Call._ops.orderBys).toEqual([['customer_entities.id', 'asc']])
    })

    test('still warns when the list count itself is capped below the matched set', async () => {
      // The old detection compared `total > sortCap`; with OM_LIST_COUNT_CAP at or
      // below the sort cap that comparison can never fire. The probe must warn anyway.
      process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '3'
      process.env.OM_LIST_COUNT_CAP = '3'
      try {
        const { engine } = buildFixture()
        const result = await engine.query('customers:customer_entity', {
          tenantId: 't1',
          organizationId: 'org1',
          fields: ['id', 'display_name'],
          sort: [{ field: 'display_name', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 2 },
        })
        expect(result.total).toBe(3)
        expect(result.meta?.listCountCapWarning).toEqual({ entity: 'customers:customer_entity', cap: 3 })
        expect(result.meta?.encryptedSortRowCapWarning).toMatchObject({
          entity: 'customers:customer_entity',
          maxRows: 3,
        })
      } finally {
        delete process.env.OM_LIST_COUNT_CAP
      }
    })
  })

  test('keeps SQL ordering and pagination for unencrypted base fields', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'Alice' },
      ],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => [],
      }),
    )

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 10 },
    })

    const baseCall = fakeDb._calls.find((call: any) => call._ops.table === 'customer_entities')
    // A trailing `id` tiebreak is appended when the sort didn't already end on
    // `id`, so ties/NULLs don't reorder arbitrarily across pages (#5674).
    expect(baseCall._ops.orderBys).toEqual([
      ['customer_entities.display_name', 'asc'],
      ['customer_entities.id', 'asc'],
    ])
    expect(baseCall._ops.limits).toBe(10)
    expect(baseCall._ops.offsets).toBe(10)
  })

  describe('OM_LIST_COUNT_CAP boundary', () => {
    const originalCap = process.env.OM_LIST_COUNT_CAP
    afterEach(() => {
      if (originalCap === undefined) delete process.env.OM_LIST_COUNT_CAP
      else process.env.OM_LIST_COUNT_CAP = originalCap
    })

    function buildFixture(rowCount: number) {
      const rows = Array.from({ length: rowCount }, (_, i) => ({
        id: String(i + 1), tenant_id: 't1', organization_id: 'org1', display_name: `Row ${i + 1}`,
      }))
      const fakeDb = createFakeKysely({
        customer_entities: rows,
        'information_schema.columns': [
          { table_name: 'customer_entities', column_name: 'id' },
          { table_name: 'customer_entities', column_name: 'tenant_id' },
          { table_name: 'customer_entities', column_name: 'organization_id' },
          { table_name: 'customer_entities', column_name: 'deleted_at' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
      })
      const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
      return { fakeDb, engine }
    }

    const query = (engine: BasicQueryEngine) => engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id'],
      page: { page: 1, pageSize: 2 },
    })

    test('cap - 1 matching rows: exact total, no flag', async () => {
      process.env.OM_LIST_COUNT_CAP = '5'
      const { engine } = buildFixture(4)
      const result = await query(engine)
      expect(result.total).toBe(4)
      expect(result.meta?.listCountCapWarning).toBeUndefined()
    })

    test('exactly cap matching rows: exact total, no flag — a genuine total of cap is not mislabeled', async () => {
      process.env.OM_LIST_COUNT_CAP = '5'
      const { engine } = buildFixture(5)
      const result = await query(engine)
      expect(result.total).toBe(5)
      expect(result.meta?.listCountCapWarning).toBeUndefined()
    })

    test('cap + 1 matching rows: total reports cap (not the probe value) with the warning', async () => {
      process.env.OM_LIST_COUNT_CAP = '5'
      const { engine } = buildFixture(6)
      const result = await query(engine)
      expect(result.total).toBe(5)
      expect(result.meta?.listCountCapWarning).toEqual({ entity: 'customers:customer_entity', cap: 5 })
    })

    test('OM_LIST_COUNT_CAP=0: exact totals however large the set', async () => {
      process.env.OM_LIST_COUNT_CAP = '0'
      const { engine } = buildFixture(7)
      const result = await query(engine)
      expect(result.total).toBe(7)
      expect(result.meta?.listCountCapWarning).toBeUndefined()
    })

    test('unparseable value falls back to the default cap rather than disabling it', async () => {
      process.env.OM_LIST_COUNT_CAP = 'not-a-number'
      const { fakeDb, engine } = buildFixture(3)
      const result = await query(engine)
      expect(result.total).toBe(3)
      const outer = fakeDb._calls.find((call: any) => call._ops.table === '__subquery__')
      expect(outer._ops.subquery.limits).toBe(10_001)
    })
  })

  // A tiebreak sort is only worth configuring if the engine actually emits it.
  // `list.tiebreakSortField` (used by the sales line routes to keep lines with an
  // equal `line_number` in a repeatable order) is the first caller to pass more
  // than one sort element, so pin that every element reaches ORDER BY in order —
  // dropping sort[1] would silently restore the non-determinism it exists to fix.
  test('emits every sort element as an ORDER BY column, in order', async () => {
    const fakeDb = createFakeKysely({
      sales_order_lines: [
        { id: 'b', tenant_id: 't1', organization_id: 'org1', line_number: 0 },
        { id: 'a', tenant_id: 't1', organization_id: 'org1', line_number: 0 },
      ],
      'information_schema.columns': [
        { table_name: 'sales_order_lines', column_name: 'id' },
        { table_name: 'sales_order_lines', column_name: 'tenant_id' },
        { table_name: 'sales_order_lines', column_name: 'organization_id' },
        { table_name: 'sales_order_lines', column_name: 'deleted_at' },
        { table_name: 'sales_order_lines', column_name: 'line_number' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => [],
      }),
    )

    await engine.query('sales:sales_order_line', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'line_number'],
      sort: [
        { field: 'line_number', dir: SortDir.Asc },
        { field: 'id', dir: SortDir.Asc },
      ],
      page: { page: 1, pageSize: 10 },
    })

    const baseCall = fakeDb._calls.find((call: any) => call._ops.table === 'sales_order_lines')
    expect(baseCall._ops.orderBys).toEqual([
      ['sales_order_lines.line_number', 'asc'],
      ['sales_order_lines.id', 'asc'],
    ])
  })

  test('keeps each sort element on its own direction', async () => {
    const fakeDb = createFakeKysely({
      sales_order_lines: [
        { id: 'a', tenant_id: 't1', organization_id: 'org1', line_number: 1 },
      ],
      'information_schema.columns': [
        { table_name: 'sales_order_lines', column_name: 'id' },
        { table_name: 'sales_order_lines', column_name: 'tenant_id' },
        { table_name: 'sales_order_lines', column_name: 'organization_id' },
        { table_name: 'sales_order_lines', column_name: 'deleted_at' },
        { table_name: 'sales_order_lines', column_name: 'line_number' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => [],
      }),
    )

    await engine.query('sales:sales_order_line', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'line_number'],
      sort: [
        { field: 'line_number', dir: SortDir.Desc },
        { field: 'id', dir: SortDir.Asc },
      ],
      page: { page: 1, pageSize: 10 },
    })

    const baseCall = fakeDb._calls.find((call: any) => call._ops.table === 'sales_order_lines')
    expect(baseCall._ops.orderBys).toEqual([
      ['sales_order_lines.line_number', 'desc'],
      ['sales_order_lines.id', 'asc'],
    ])
  })

  describe('search_tokens coverage probe (#4723 parity)', () => {
    type ProbeDbLog = { _calls: Array<{ _ops: { table: string } }> }

    const countProbes = (fakeDb: ProbeDbLog): number =>
      fakeDb._calls.filter((call) => call._ops.table === 'search_tokens').length

    const buildEngine = (fakeDb: unknown): BasicQueryEngine => new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )

    const buildDb = () => createFakeKysely({
      users: [],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
    })

    test('is skipped when the query carries no like/ilike filter', async () => {
      const fakeDb = buildDb()
      const engine = buildEngine(fakeDb)

      await engine.query('auth:user', {
        tenantId: 't1',
        organizationId: 'org1',
        filters: { is_active: { $eq: true } },
      })

      expect(countProbes(fakeDb)).toBe(0)
    })

    test('still runs when the query actually searches', async () => {
      const fakeDb = buildDb()
      const engine = buildEngine(fakeDb)

      await engine.query('auth:user', {
        tenantId: 't1',
        organizationId: 'org1',
        filters: { email: { $ilike: '%abc%' } },
      })

      expect(countProbes(fakeDb)).toBeGreaterThan(0)
    })
  })
})

describe('BasicQueryEngine entity-extension joins', () => {
  function extensionJoins(fakeDb: any, baseTable: string): any[] {
    const baseCall = fakeDb._calls.find((builder: any) => builder._ops.table === baseTable)
    expect(baseCall).toBeTruthy()
    return baseCall._ops.joins.filter((entry: any) => Object.keys(entry.aliasObj)[0].startsWith('ext_'))
  }

  async function joinFor(entity: string, baseTable: string): Promise<any> {
    const fakeDb = createFakeKysely()
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine.query(entity, {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id'],
      includeExtensions: true,
    })
    const joins = extensionJoins(fakeDb, baseTable)
    expect(joins).toHaveLength(1)
    return joins[0]
  }

  test('prefers a declared table over the derived plural', async () => {
    const join = await joinFor('customers:customer_entity', 'customer_entities')
    expect(join.aliasObj).toEqual({ ext_example_customer_priority: 'example_customer_priorities' })
    expect(join.conditions).toEqual([
      {
        method: 'on',
        args: ['ext_example_customer_priority.customer_id', '=', 'customer_entities.id'],
      },
    ])
  })

  test('falls back to the derived plural when no table is declared', async () => {
    // `policy` ends in `y`, so the correct plural is `policies`. This previously asserted
    // `policys`, pinning a separate inline `+s` pluralizer that the extension-join path used
    // instead of the file's own `pluralizeBaseName` — the very bug that made
    // `example_customer_priority` derive `example_customer_prioritys` and forced the
    // `table` override into existence.
    const join = await joinFor('auth:role', 'roles')
    expect(join.aliasObj).toEqual({ ext_example_role_policy: 'example_role_policies' })
    expect(join.conditions).toEqual([
      { method: 'on', args: ['ext_example_role_policy.role_id', '=', 'roles.id'] },
    ])
  })

  test('ignores a declared table that is not a bare identifier', async () => {
    const join = await joinFor('auth:session', 'sessions')
    expect(join.aliasObj).toEqual({ ext_example_session_note: 'example_session_notes' })
  })
})

describe('BasicQueryEngine like/ilike routing by column encryption', () => {
  // The gate stays off by default per #5383, so these cases opt in explicitly to pin the
  // declared-ILIKE behavior a deployment gets by setting the switch; the last one flips it back
  // off and pins the legacy rewrite-everything behavior that is the shipped default.
  beforeEach(() => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
  })
  afterEach(() => {
    delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
  })

  // The token rewrite exists because ILIKE against ciphertext cannot match. On a plaintext
  // column SQL ILIKE is exact, and the rewrite silently changes the result set: tokenization
  // splits on non-alphanumerics and drops tokens shorter than minTokenLength, so a
  // document-number search like "ZK 1/2026" degrades to the tokens {202, 2026} and matches
  // every record from that year instead of the one document.
  const fakeDbWithTokens = () => createFakeKysely({
    customer_entities: [],
    search_tokens: [{ one: 1 }],
    'information_schema.tables': [{ table_name: 'search_tokens' }],
    'information_schema.columns': [
      { table_name: 'customer_entities', column_name: 'tenant_id' },
      { table_name: 'customer_entities', column_name: 'display_name' },
    ],
  })

  const ilikePatternsFor = (fakeDb: any, table: string, column: string): string[] => {
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === table)
    if (!baseCall) return []
    return baseCall._ops.wheres
      .filter((w: any) => Array.isArray(w) && String(w[0]).includes(column) && w[1] === 'ilike')
      .map((w: any) => String(w[2]))
  }

  test('a plaintext base column runs as SQL ILIKE even when tokens are available', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: async () => [] }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%ZK 1/2026%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    // Multi-word terms are ANDed per word rather than matched as one literal substring -- see the
    // TC-RESO-009 case below for why that distinction is the whole point of the reroute.
    expect(ilikePatternsFor(fakeDb, 'customer_entities', 'display_name')).toEqual(['%ZK%', '%1/2026%'])
  })

  // #5803 regression guard, reported by CI on the first shape of this fix. The token subquery
  // matched a value carrying EVERY token in any order with anything in between, so
  // `?search=Warehouse <stamp>` matched `Warehouse A <stamp>`; TC-RESO-009 pins that as required
  // behavior. One verbatim `ILIKE '%Warehouse <stamp>%'` would not match -- the `A ` sits between
  // the words -- so the reroute has to AND one containment predicate per word to be a fix rather
  // than a trade of one broken search for another.
  test('a multi-word term matches words in order-independent positions, as the token path did', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: async () => [] }) as any,
    )

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%Warehouse 1757%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(ilikePatternsFor(fakeDb, 'customer_entities', 'display_name')).toEqual(['%Warehouse%', '%1757%'])
  })

  test('an encrypted base column still routes through search tokens', async () => {
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDbWithTokens() as any,
      () => ({ getEncryptedFieldNames: async () => ['display_name'] }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%avision%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).toHaveBeenCalled()
  })

  test('no service + encryption disabled: nothing is ciphertext, ILIKE stays exact', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    try {
      const fakeDb = fakeDbWithTokens()
      const engine = new BasicQueryEngine({} as any, () => fakeDb as any)
      const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

      await engine.query('customers:customer_entity', {
        tenantId: 't1',
        fields: ['id'],
        filters: { display_name: { $ilike: '%avision%' } },
        page: { page: 1, pageSize: 10 },
      })

      expect(applySearchTokensSpy).not.toHaveBeenCalled()
      const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
      const ilikeWhere = baseCall._ops.wheres.some(
        (w: any) => Array.isArray(w) && String(w[0]).includes('display_name') && w[1] === 'ilike' && w[2] === '%avision%',
      )
      expect(ilikeWhere).toBe(true)
    } finally {
      delete process.env.TENANT_DATA_ENCRYPTION
    }
  })

  test('no service + encryption enabled: the map is unknown, the token rewrite is kept', async () => {
    // A swallowed DI failure looks exactly like "no service". Guessing "plaintext" here would
    // run ILIKE against ciphertext (zero rows, silently) -- so the gate stays inert instead.
    const engine = new BasicQueryEngine({} as any, () => fakeDbWithTokens() as any)
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%avision%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).toHaveBeenCalled()
  })

  test('a camelCase encryption-map entry still routes its column through tokens', async () => {
    // Encryption maps may declare `displayName` while the filter carries the column name
    // `display_name` (TenantDataEncryptionService resolves both). A raw name comparison would
    // misread that ciphertext column as plaintext and run ILIKE against ciphertext -- zero rows,
    // silently. The gate must match across name shapes.
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDbWithTokens() as any,
      () => ({ getEncryptedFieldNames: async () => ['displayName'] }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%avision%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).toHaveBeenCalled()
  })

  // #5803: the reported regression. `2026-08` and `2026-01` tokenize to the identical set
  // {202, 2026} because the fragment that tells them apart is shorter than minTokenLength, so the
  // token rewrite answered a search for one period with the other one. The declared predicate has
  // to reach SQL verbatim for the exact row to come back at all.
  test('a search term whose distinguishing fragment is dropped by the tokenizer still reaches SQL verbatim', async () => {
    const fakeDb = createFakeKysely({
      accounting_periods: [],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'accounting_periods', column_name: 'tenant_id' },
        { table_name: 'accounting_periods', column_name: 'period_code' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: async () => [] }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('accounting:accounting_period', {
      tenantId: 't1',
      fields: ['id'],
      filters: { period_code: { $ilike: '%2026-08%' } },
      page: { page: 1, pageSize: 10 },
    })

    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'accounting_periods')
    expect(baseCall).toBeTruthy()
    const ilikeWhere = baseCall._ops.wheres.some(
      (w: any) => Array.isArray(w) && String(w[0]).includes('period_code') && w[1] === 'ilike' && w[2] === '%2026-08%',
    )
    expect(ilikeWhere).toBe(true)
  })

  // #5803: `08` tokenizes to nothing at all, and the token path answered that with "no predicate"
  // -- every row in the table. A filter that matches everything is never the honest reading of a
  // declared containment predicate.
  test('a term too short to tokenize filters instead of being dropped', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: async () => [] }) as any,
    )

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: '%08%' } },
      page: { page: 1, pageSize: 10 },
    })

    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    const ilikeWhere = baseCall._ops.wheres.some(
      (w: any) => Array.isArray(w) && String(w[0]).includes('display_name') && w[1] === 'ilike' && w[2] === '%08%',
    )
    expect(ilikeWhere).toBe(true)
  })

  test('with the flag explicitly off the token rewrite is kept even for plaintext columns', () => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'false'
    const fakeDb = fakeDbWithTokens()
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: async () => [] }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    return engine
      .query('customers:customer_entity', {
        tenantId: 't1',
        fields: ['id'],
        filters: { display_name: { $ilike: '%avision%' } },
        page: { page: 1, pageSize: 10 },
      })
      .then(() => {
        expect(applySearchTokensSpy).toHaveBeenCalled()
      })
  })
})

describe('BasicQueryEngine untokenizable search term on encrypted columns (#11748, flag off)', () => {
  // A term shorter than minTokenLength (`zx`) yields no token hashes. On a column the encryption
  // map KNOWS is encrypted the ILIKE fallback runs against ciphertext, so the filter must compile
  // to `false` (match nothing) rather than reach SQL as ILIKE or be dropped -- the list used to
  // return every record. Plaintext columns keep the ILIKE fallback.
  const { sql } = require('kysely')
  const isSqlFalse = (where: unknown) =>
    Array.isArray(where) && where.length === 1 && typeof where[0]?.toOperationNode === 'function'
    && JSON.stringify(where[0].toOperationNode()) === JSON.stringify(sql`false`.toOperationNode())

  const fakeDbWithTokens = () => createFakeKysely({
    customer_entities: [],
    users: [],
    roles: [],
    search_tokens: [{ one: 1 }],
    'information_schema.tables': [{ table_name: 'search_tokens' }],
    'information_schema.columns': [
      { table_name: 'customer_entities', column_name: 'tenant_id' },
      { table_name: 'customer_entities', column_name: 'display_name' },
      { table_name: 'customer_entities', column_name: 'status' },
      { table_name: 'roles', column_name: 'tenant_id' },
      { table_name: 'users', column_name: 'email' },
      { table_name: 'users', column_name: 'name' },
      { table_name: 'users', column_name: 'role_id' },
    ],
  })

  const baseWheres = (fakeDb: any, table: string): any[] =>
    fakeDb._calls.find((b: any) => b._ops.table === table)?._ops.wheres ?? []

  const ilikeOn = (wheres: any[], column: string, pattern: string) =>
    wheres.some((w: any) => Array.isArray(w) && String(w[0]).includes(column) && w[1] === 'ilike' && w[2] === pattern)

  const engineWith = (fakeDb: any, service?: { getEncryptedFieldNames: (entity: string) => Promise<string[]> }) =>
    new BasicQueryEngine({} as any, () => fakeDb as any, service ? () => service as any : undefined)

  test('a KNOWN-encrypted base column matches nothing instead of running ILIKE on ciphertext', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = engineWith(fakeDb, { getEncryptedFieldNames: async () => ['displayName'] })
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')

    await engine.query('customers:customer_entity', {
      tenantId: 't1', fields: ['id'],
      filters: { display_name: { $ilike: '%zx%' } },
      page: { page: 1, pageSize: 10 },
    })

    const wheres = baseWheres(fakeDb, 'customer_entities')
    expect(applySearchTokensSpy).not.toHaveBeenCalled()
    expect(wheres.some(isSqlFalse)).toBe(true)
    expect(ilikeOn(wheres, 'display_name', '%zx%')).toBe(false)
  })

  test('a plaintext base column keeps the ILIKE fallback for a short term', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = engineWith(fakeDb, { getEncryptedFieldNames: async () => ['displayName'] })

    await engine.query('customers:customer_entity', {
      tenantId: 't1', fields: ['id'],
      filters: { status: { $ilike: '%zx%' } },
      page: { page: 1, pageSize: 10 },
    })

    const wheres = baseWheres(fakeDb, 'customer_entities')
    expect(wheres.some(isSqlFalse)).toBe(false)
    expect(ilikeOn(wheres, 'status', '%zx%')).toBe(true)
  })

  test('an unknown encryption map keeps the legacy ILIKE fallback', async () => {
    const fakeDb = fakeDbWithTokens()
    const engine = engineWith(fakeDb)

    await engine.query('customers:customer_entity', {
      tenantId: 't1', fields: ['id'],
      filters: { display_name: { $ilike: '%zx%' } },
      page: { page: 1, pageSize: 10 },
    })

    const wheres = baseWheres(fakeDb, 'customer_entities')
    expect(wheres.some(isSqlFalse)).toBe(false)
    expect(ilikeOn(wheres, 'display_name', '%zx%')).toBe(true)
  })

  test.each([
    ['email', true],
    ['name', false],
  ] as const)('a joined %s column fails closed only when the joined map knows it is encrypted', async (column, failsClosed) => {
    const fakeDb = fakeDbWithTokens()
    const engine = engineWith(fakeDb, {
      getEncryptedFieldNames: async (entity: string) => entity === 'auth:user' ? ['email'] : [],
    })

    await engine.query('auth:role', {
      tenantId: 't1', fields: ['id'],
      joins: [{
        alias: 'member', table: 'users', entityId: 'auth:user',
        from: { field: 'id' }, to: { field: 'role_id' },
      }],
      filters: { [`member.${column}`]: { $ilike: '%zx%' } },
      page: { page: 1, pageSize: 10 },
    })

    const allWheres = fakeDb._calls.flatMap((call: any) => call._ops.wheres)
    expect(allWheres.some(isSqlFalse)).toBe(failsClosed)
    expect(ilikeOn(allWheres, column, '%zx%')).toBe(!failsClosed)
  })

  test('an index-doc field known to be encrypted matches nothing for a short term', () => {
    const engine = engineWith(fakeDbWithTokens())
    const wheres: any[] = []
    const q: any = { where: (...args: any[]) => { wheres.push(args); return q } }
    const run = (knownEncrypted: boolean) => (engine as any).applyIndexDocFilter(q, {
      entity: 'example:thing', field: 'title', op: 'ilike', value: '%zx%',
      recordIdColumn: 'things.id', tenantId: 't1', organizationScope: null, withDeleted: false,
      searchActive: true, searchConfig: resolveSearchConfig(), knownEncrypted,
    })
    run(false)
    expect(wheres).toHaveLength(0)
    run(true)
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0])).toBe(true)
  })
})

describe('BasicQueryEngine plaintext token-search narrowing (#5803, flag off)', () => {
  // With OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS off (the #5383 default) every column stays on
  // the token path, but a column the encryption map reports as PLAINTEXT gets the token EXISTS ANDed
  // with a folded per-word containment predicate, so `2026-08` can no longer match `2026-01`.
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = require('kysely')
  const compiler = new Kysely({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: (db: unknown) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })

  beforeEach(() => {
    delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
  })

  const run = async (value: string, readEncryptedFieldNames: (...args: unknown[]) => Promise<string[]>) => {
    const fakeDb = createFakeKysely({
      customer_entities: [],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({ getEncryptedFieldNames: readEncryptedFieldNames }) as any,
    )
    const applySearchTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')
    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id'],
      filters: { display_name: { $ilike: value } },
      page: { page: 1, pageSize: 10 },
    })
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    const wheres: any[] = baseCall._ops.wheres
    const containment = wheres
      .filter((w) => Array.isArray(w) && w.length === 1 && typeof w[0]?.compile === 'function')
      .map((w) => w[0].compile(compiler))
      .filter((compiled: { sql: string }) => compiled.sql.includes('normalize('))
    return { applySearchTokensSpy, wheres, containment }
  }

  test('a plaintext column keeps the uncorrelated token IN subquery and ANDs the folded containment', async () => {
    const { applySearchTokensSpy, wheres, containment } = await run('%2026-08%', async () => ['primary_email'])
    expect(applySearchTokensSpy).toHaveBeenCalled()
    expect(wheres.some((w) => Array.isArray(w) && w[0] === 'expr' && typeof w[1]?.toOperationNode === 'function')).toBe(true)
    expect(wheres.some((w) => Array.isArray(w) && w[0] === 'exists')).toBe(false)
    expect(containment).toHaveLength(1)
    expect(containment[0].sql).toContain('normalize(("customer_entities"."display_name")::text, NFKD)')
    expect(containment[0].sql).toMatch(/ ilike \$\d+$/)
    expect(containment[0].parameters).toContain('%2026%08%')
  })

  test('multi-word terms stay word-order independent (TC-RESO-009)', async () => {
    const { containment } = await run('%Warehouse 1757%', async () => [])
    expect(containment).toHaveLength(1)
    expect(containment[0].sql).toContain('ilike all (array[')
    expect(containment[0].parameters).toEqual(expect.arrayContaining(['%warehouse%', '%1757%']))
  })

  test('an encrypted column keeps the uncorrelated token IN subquery alone', async () => {
    const { applySearchTokensSpy, wheres, containment } = await run('%2026-08%', async () => ['displayName'])
    expect(applySearchTokensSpy).toHaveBeenCalled()
    expect(wheres.some((w) => Array.isArray(w) && w[0] === 'expr' && typeof w[1]?.toOperationNode === 'function')).toBe(true)
    expect(wheres.some((w) => Array.isArray(w) && w[0] === 'exists')).toBe(false)
    expect(containment).toHaveLength(0)
    expect(wheres.some((w) => Array.isArray(w) && w[1] === 'ilike')).toBe(false)
  })

  test('compiled BasicQueryEngine.applySearchTokens SQL is uncorrelated and index-friendly (#11862)', () => {
    const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = require('kysely')
    const kysely = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db: any) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const engine = new BasicQueryEngine({} as any, () => kysely as any)
    const base = kysely.selectFrom('customer_entities').select('customer_entities.id')
    const { applied, builder } = (engine as any).applySearchTokens(base, {
      entity: 'customers:customer_entity',
      field: 'primary_email',
      hashes: ['hash-a', 'hash-b'],
      recordIdColumn: 'customer_entities.id',
      tenantId: 'tenant-1',
      organizationScope: { ids: ['org-1'], includeNull: false },
    })
    expect(applied).toBe(true)
    const compiled = builder.compile()
    expect(compiled.sql).toContain('"customer_entities"."id"::text in (select "st_0"."entity_id" from "search_tokens" as "st_0"')
    expect(compiled.sql).not.toContain('exists (')
    expect(compiled.sql).not.toContain('is not distinct from')
    expect(compiled.sql).toContain('"st_0"."tenant_id" = $')
    expect(compiled.sql).toContain('group by "st_0"."entity_id"')
    expect(compiled.sql).toContain('having count(distinct "st_0"."token_hash") >= $')
    const subSql = compiled.sql.slice(compiled.sql.indexOf('(select "st_0"."entity_id"'))
    expect(subSql).not.toContain('"customer_entities"."id"')

    const nullTenant = (engine as any).applySearchTokens(base, {
      entity: 'customers:customer_entity',
      field: 'primary_email',
      hashes: ['hash-a'],
      recordIdColumn: 'customer_entities.id',
      tenantId: null,
    }).builder.compile()
    expect(nullTenant.sql).toContain('"st_1"."tenant_id" is null')
    expect(nullTenant.sql).not.toContain('is not distinct from')
  })

  test('uses tokenizeStrictQuery for search_tokens hashes (single hash for Lina, partial-aware lin lina)', async () => {
    const prevPartial = process.env.OM_SEARCH_ENABLE_PARTIAL
    try {
      process.env.OM_SEARCH_ENABLE_PARTIAL = 'true'
      const partialCfg = resolveSearchConfig()
      const linaHash = hashToken('lina', partialCfg)
      const linHash = hashToken('lin', partialCfg)

      const { applySearchTokensSpy: linaSpy } = await run('%Lina%', async () => ['displayName'])
      expect(linaSpy).toHaveBeenCalled()
      for (const call of linaSpy.mock.calls) {
        expect(call[1].hashes).toEqual([linaHash])
        expect(call[1].hashes).not.toContain(linHash)
      }

      const { applySearchTokensSpy: linLinaPartialSpy } = await run('%lin lina%', async () => ['displayName'])
      expect(linLinaPartialSpy).toHaveBeenCalled()
      for (const call of linLinaPartialSpy.mock.calls) {
        expect(call[1].hashes).toEqual([linaHash])
      }

      process.env.OM_SEARCH_ENABLE_PARTIAL = 'false'
      const exactCfg = resolveSearchConfig()
      const { applySearchTokensSpy: linLinaExactSpy } = await run('%lin lina%', async () => ['displayName'])
      expect(linLinaExactSpy).toHaveBeenCalled()
      for (const call of linLinaExactSpy.mock.calls) {
        expect(call[1].hashes).toEqual([
          hashToken('lin', exactCfg),
          hashToken('lina', exactCfg),
        ])
      }
    } finally {
      if (prevPartial === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
      else process.env.OM_SEARCH_ENABLE_PARTIAL = prevPartial
    }
  })

  test('an unreadable encryption map keeps the legacy token-only predicate', async () => {
    let likeNarrowingLookup = true
    const { applySearchTokensSpy, containment } = await run('%2026-08%', async () => {
      if (likeNarrowingLookup) {
        likeNarrowingLookup = false
        throw new Error('kms down')
      }
      return []
    })
    expect(applySearchTokensSpy).toHaveBeenCalled()
    expect(containment).toHaveLength(0)
  })
})

describe('module-scoped column-existence cache (#5605)', () => {
  const columnProbes = (fakeDb: any) =>
    fakeDb._calls.filter((b: any) => b._ops.table === 'information_schema.columns')

  const columnProbesFor = (fakeDb: any, column: string) =>
    columnProbes(fakeDb).filter((b: any) =>
      b._ops.wheres.some((w: any) => Array.isArray(w) && w[0] === 'column_name' && w[1] === '=' && w[2] === column)
    )

  const hasTenantGuard = (fakeDb: any) => {
    const baseCall = fakeDb._calls.find((b: any) => b._ops.table === 'customer_entities')
    return !!baseCall?._ops.wheres.some(
      (w: any) => Array.isArray(w) && w[0] === 'customer_entities.tenant_id' && w[1] === '=' && w[2] === 't1',
    )
  }

  const originalTtl = process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS
  const originalMaxEntries = process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES

  afterEach(() => {
    if (originalTtl === undefined) delete process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS
    else process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS = originalTtl
    if (originalMaxEntries === undefined) delete process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES
    else process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES = originalMaxEntries
    jest.restoreAllMocks()
  })

  test('the column-existence cache is shared across separate engine instances', async () => {
    // `createRequestContainer()` builds a fresh `BasicQueryEngine` per HTTP request.
    // The cache must live on the module, not the instance, so a later "request" (a
    // second engine here) reuses the first request's answer instead of re-probing
    // `information_schema.columns`.
    const fakeDb = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
      ],
    })
    const queryOpts = { tenantId: 't1', fields: ['id'], page: { page: 1, pageSize: 10 } }

    const engine1 = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine1.query('customers:customer_entity', queryOpts)
    const probesAfterFirstEngine = columnProbes(fakeDb).length
    expect(probesAfterFirstEngine).toBeGreaterThan(0)

    const engine2 = new BasicQueryEngine({} as any, () => fakeDb as any)
    await engine2.query('customers:customer_entity', queryOpts)
    expect(columnProbes(fakeDb).length).toBe(probesAfterFirstEngine)
  })

  test('a missing column is remembered as false instead of being re-queried on every call', async () => {
    // Before the fix, `columnExists` deleted a `false` result instead of caching it,
    // so `organization_id` (absent here) was re-queried once per query projection
    // ('full' and 'count') within a single `.query()` call.
    const fakeDb = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [{ table_name: 'customer_entities', column_name: 'organization_id' }],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id'],
      page: { page: 1, pageSize: 10 },
    })

    expect(columnProbesFor(fakeDb, 'organization_id').length).toBe(1)
  })

  test('a cached negative expires, so a migrated-in scope column is picked up without a process restart', async () => {
    // A cached `false` is consumed where the tenant/organization/soft-delete predicates
    // are applied, so a stale one does not merely slow a query down — it silently drops
    // a scope guard. The TTL bounds that window: a migration applied against a running
    // process (`yarn dev`, or pods not recycled by a separate migration release step)
    // converges once the entry expires instead of never.
    const now = 1_700_000_000_000
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now)

    const beforeMigration = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [{ table_name: 'customer_entities', column_name: 'organization_id' }],
    })
    const queryOpts = { tenantId: 't1', fields: ['id'], page: { page: 1, pageSize: 10 } }
    await new BasicQueryEngine({} as any, () => beforeMigration as any).query('customers:customer_entity', queryOpts)
    expect(columnProbesFor(beforeMigration, 'tenant_id').length).toBe(1)
    expect(hasTenantGuard(beforeMigration)).toBe(false)

    // Same process, same cache — a second request while the entry is still fresh reuses
    // the negative and does not re-probe, even though the column now exists.
    const afterMigration = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
      ],
    })
    await new BasicQueryEngine({} as any, () => afterMigration as any).query('customers:customer_entity', queryOpts)
    expect(columnProbesFor(afterMigration, 'tenant_id').length).toBe(0)
    expect(hasTenantGuard(afterMigration)).toBe(false)

    nowSpy.mockReturnValue(now + 300_001)

    const afterTtl = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
      ],
    })
    await new BasicQueryEngine({} as any, () => afterTtl as any).query('customers:customer_entity', queryOpts)
    expect(columnProbesFor(afterTtl, 'tenant_id').length).toBe(1)
    expect(hasTenantGuard(afterTtl)).toBe(true)
  })

  test('the cache is bounded, so caller-supplied sort fields cannot grow it without limit', async () => {
    // `columnExists` is reached with raw request input through `resolveBaseColumn` —
    // `sortField` arrives from the query string and many list schemas type it as a plain
    // string. Without a cap, one distinct name per request would be retained for the
    // lifetime of the process.
    process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES = '4'
    const fakeDb = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [{ table_name: 'customer_entities', column_name: 'organization_id' }],
    })
    const engine = new BasicQueryEngine({} as any, () => fakeDb as any)

    for (let index = 0; index < 20; index += 1) {
      await engine.query('customers:customer_entity', {
        tenantId: 't1',
        fields: ['id'],
        sort: [{ field: `attacker_supplied_${index}`, dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
      })
      expect(columnExistsCacheSize()).toBeLessThanOrEqual(4)
    }
  })

  test('OM_QUERY_COLUMN_EXISTS_CACHE_MS=0 disables the memo and probes per request again', async () => {
    process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS = '0'
    const fakeDb = createFakeKysely({
      customer_entities: [],
      'information_schema.columns': [
        { table_name: 'customer_entities', column_name: 'tenant_id' },
      ],
    })
    const queryOpts = { tenantId: 't1', fields: ['id'], page: { page: 1, pageSize: 10 } }

    await new BasicQueryEngine({} as any, () => fakeDb as any).query('customers:customer_entity', queryOpts)
    const probesAfterFirstEngine = columnProbesFor(fakeDb, 'tenant_id').length
    expect(probesAfterFirstEngine).toBeGreaterThan(0)
    expect(columnExistsCacheSize()).toBe(0)

    await new BasicQueryEngine({} as any, () => fakeDb as any).query('customers:customer_entity', queryOpts)
    expect(columnProbesFor(fakeDb, 'tenant_id').length).toBeGreaterThan(probesAfterFirstEngine)
  })
})

describe('BasicQueryEngine encrypted-search response diagnostics', () => {
  test.each([
    ['$eq', '=', 'synthetic-name'],
    ['$ne', '!=', 'synthetic-name'],
    ['$in', 'in', ['synthetic-name']],
    ['$nin', 'not in', ['synthetic-name']],
  ] as const)('warns about encrypted %s without changing the SQL predicate', async (operator, sqlOperator, value) => {
    resetCiphertextLikeWarnCache()
    const records: LoggerExtensionRecord[] = []
    const dispose = registerLoggerExtension({ emit: (record) => records.push(record) })
    const fakeDb = createFakeKysely({
      customer_entities: [],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': ['tenant_id', 'display_name', 'display_name_hash']
        .map((column_name) => ({ table_name: 'customer_entities', column_name })),
    })
    const service = { getEncryptedFieldNames: async () => ['displayName'] }
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      () => fakeDb as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>>,
      () => service as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[2]>>,
    )
    try {
      const result = await engine.query('customers:customer_entity', {
        tenantId: 'synthetic-tenant', fields: ['id'],
        filters: { display_name: { [operator]: value }, display_name_hash: 'synthetic-hash' },
      })

      expect(fakeDb._calls.find((call) => call._ops.table === 'customer_entities')?._ops.wheres)
        .toContainEqual(['customer_entities.display_name', sqlOperator, value])
      expect(fakeDb._calls.some((call) => call._ops.table === 'search_tokens')).toBe(false)
      expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
      const warnings = records.filter(({ fields }) => fields.reason === 'equality-on-ciphertext')
      expect(warnings.map(({ fields }) => fields)).toEqual([{
        component: 'query', entity: 'customers:customer_entity', field: 'display_name',
        reason: 'equality-on-ciphertext', hint: expect.stringContaining('deterministic hash column'),
      }])
    } finally {
      dispose()
    }
  })

  test.each(['development', 'production'])('reports joined encrypted-field diagnostics only outside production (%s)', async (environment) => {
    const originalEnvironment = process.env.NODE_ENV
    process.env.NODE_ENV = environment
    const fakeDb = createFakeKysely({ roles: [], users: [], search_tokens: [] })
    const service = { getEncryptedFieldNames: async (entity: string) => entity === 'auth:user' ? ['email'] : [] }
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      () => fakeDb as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>>,
      () => service as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[2]>>,
    )
    const organizationId = 'private-joined-org'
    const searchTerm = 'private-joined-search'
    try {
      for (const tenantId of ['private-joined-tenant-a', 'private-joined-tenant-b']) {
        const result = await engine.query('auth:role', {
          tenantId, organizationId, fields: ['id'],
          joins: [{
            alias: 'member', table: 'users', entityId: 'auth:user',
            from: { field: 'id' }, to: { field: 'role_id' },
          }],
          filters: { 'member.email': { $ilike: `%${searchTerm}%` } },
        })
        if (environment === 'production') {
          expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
        } else {
          expect(result.meta?.ciphertextSearchWarnings).toEqual([{
            entity: 'auth:user', field: 'email', reason: 'no-search-tokens',
            hint: expect.stringContaining('query_index'),
          }])
          for (const privateValue of [searchTerm, tenantId, organizationId]) {
            expect(JSON.stringify(result.meta)).not.toContain(privateValue)
          }
        }
      }
    } finally {
      process.env.NODE_ENV = originalEnvironment
    }
  })

  test.each(['development', 'production'])('reports missing scoped tokens only outside production (%s)', async (environment) => {
    const originalEnvironment = process.env.NODE_ENV
    process.env.NODE_ENV = environment
    const fakeDb = createFakeKysely({ users: [], search_tokens: [] })
    const service = { getEncryptedFieldNames: async () => ['email'] }
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      () => fakeDb as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>>,
      () => service as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[2]>>,
    )
    try {
      for (const tenantId of ['diagnostic-tenant-a', 'diagnostic-tenant-b']) {
        const result = await engine.query('auth:user', {
          tenantId, organizationId: 'diagnostic-org', fields: ['id'],
          filters: { email: { $ilike: '%private-search-term%' } },
        })
        if (environment === 'production') {
          expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
        } else {
          expect(result.meta?.ciphertextSearchWarnings).toEqual([{
            entity: 'auth:user', field: 'email', reason: 'no-search-tokens',
            hint: expect.stringContaining('query_index'),
          }])
          expect(JSON.stringify(result.meta)).not.toContain('private-search-term')
          expect(JSON.stringify(result.meta)).not.toContain(tenantId)
        }
      }
    } finally {
      process.env.NODE_ENV = originalEnvironment
    }
  })
})

describe('BasicQueryEngine decrypt tenant binding (#5430)', () => {
  const informationSchema = [
    { table_name: 'customer_entities', column_name: 'id' },
    { table_name: 'customer_entities', column_name: 'tenant_id' },
    { table_name: 'customer_entities', column_name: 'organization_id' },
    { table_name: 'customer_entities', column_name: 'deleted_at' },
    { table_name: 'customer_entities', column_name: 'display_name' },
  ]

  function setup(rows: any[], encryptedFieldNames: string[] = ['display_name']) {
    const fakeDb = createFakeKysely({ customer_entities: rows, 'information_schema.columns': informationSchema })
    const decryptCalls: Array<{ tenantId: string | null; organizationId: string | null }> = []
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => encryptedFieldNames,
        decryptEntityPayload: async (_entityId: any, _payload: any, tenantId: any, organizationId: any) => {
          decryptCalls.push({ tenantId, organizationId })
          return { display_name: 'PLAINTEXT' }
        },
      }),
    )
    return { engine, decryptCalls, fakeDb }
  }

  // Every column named in any SELECT issued against the base table.
  const selectedBaseColumns = (fakeDb: any): string[] =>
    fakeDb._calls
      .filter((call: any) => call._ops.table === 'customer_entities')
      .flatMap((call: any) => selectAliases(call))

  test('returns ciphertext and never fetches a DEK when the row tenant contradicts the query tenant', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-1' },
    ])
    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toEqual([])
    expect((result.items[0] as any).display_name).toBe('cipher-1')
  })

  test('still decrypts a row whose tenant matches the query tenant', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
    ])
    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toEqual([{ tenantId: 'tenant-a', organizationId: 'org1' }])
    expect((result.items[0] as any).display_name).toBe('PLAINTEXT')
  })

  // Both engines require `opts.tenantId` on every query, so a row that carries no tenant of its
  // own — a global row on an `omitAutomaticTenantOrgScope` read — is the only fallback case left.
  test('a row with no tenant of its own still decrypts under the caller tenant', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: null, organization_id: null, display_name: 'cipher-1' },
    ])
    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      omitAutomaticTenantOrgScope: true,
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toEqual([{ tenantId: 'tenant-a', organizationId: null }])
    expect((result.items[0] as any).display_name).toBe('PLAINTEXT')
  })

  test('performs no DEK lookup at all when the query declines decryption', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
    ])
    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toEqual([])
    expect((result.items[0] as any).display_name).toBe('cipher-1')
  })

  test('an explicit true keeps decrypting, as does omitting the flag', async () => {
    for (const decryptEncryptedFields of [true, undefined]) {
      const { engine, decryptCalls } = setup([
        { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      ])
      const result = await engine.query('customers:customer_entity', {
        tenantId: 'tenant-a',
        decryptEncryptedFields,
        fields: ['id', 'display_name'],
        page: { page: 1, pageSize: 10 },
      })
      expect(decryptCalls).toHaveLength(1)
      expect((result.items[0] as any).display_name).toBe('PLAINTEXT')
    }
  })

  // A declined query must not take the plaintext-sort path: that path exists only to sort on
  // decrypted values, so running it without decryption scans the full candidate set and then
  // orders by ciphertext. It reads the encryption MAP once — not a DEK — only to warn that the
  // requested sort has degraded to ciphertext ordering.
  test('a declined query resolves no encrypted sort fields and never scans for a plaintext sort', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [
        { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-b' },
        { id: '2', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-a' },
      ],
      'information_schema.columns': informationSchema,
    })
    const decryptCalls: string[] = []
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async () => {
          decryptCalls.push('called')
          return { display_name: 'PLAINTEXT' }
        },
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })

    expect(decryptCalls).toEqual([])
    expect((result.items[0] as any).display_name).toBe('cipher-b')
    const baseCalls = fakeDb._calls.filter((call: any) => call._ops.table === 'customer_entities')
    // The plaintext-sort path issues a second (phase-1 candidate) query with no ORDER BY;
    // a declined query must stay on the single ordinary SQL-ordered read.
    expect(baseCalls.some((call: any) => call._ops.orderBys?.length > 0)).toBe(true)
  })

  test('answers EncryptionUnavailableError when the row key lookup is unavailable, never the stored row (D32)', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [{ id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' }],
      'information_schema.columns': informationSchema,
    })
    const driverError = new Error('driver down')
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async () => {
          throw new EncryptionUnavailableError({ cause: driverError })
        },
      }),
    )

    const rejection = engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })

    await expect(rejection).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(rejection).rejects.toMatchObject({ status: 503, cause: driverError })
  })

  test('keeps the stored row when the decrypt fails for another cause', async () => {
    const fakeDb = createFakeKysely({
      customer_entities: [{ id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' }],
      'information_schema.columns': informationSchema,
    })
    const engine = new BasicQueryEngine(
      {} as any,
      () => fakeDb as any,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async () => {
          throw new Error('unexpected payload')
        },
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })

    expect((result.items[0] as any).display_name).toBe('cipher-1')
  })

  test('an omitAutomaticTenantOrgScope query still decrypts by default', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: null, organization_id: null, display_name: 'cipher-1' },
    ])
    await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      omitAutomaticTenantOrgScope: true,
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toHaveLength(1)
  })

  // The decision reads the row's own tenant_id, so a `fields` list that omits it would leave
  // `rowTenantId` null and make the guard inert on exactly the routes that project narrowly
  // (e.g. the deals map route). The engine widens the projection and strips the column back out.
  describe('tenant_id is carried into the decrypt decision regardless of the projection', () => {
    test('a projection without tenant_id still refuses a foreign-tenant row', async () => {
      const { engine, decryptCalls, fakeDb } = setup([
        { id: '1', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-1' },
      ])
      const result = await engine.query('customers:customer_entity', {
        tenantId: 'tenant-a',
        fields: ['id', 'organization_id', 'display_name'],
        page: { page: 1, pageSize: 10 },
      })
      expect(selectedBaseColumns(fakeDb)).toContain('tenant_id')
      expect(decryptCalls).toEqual([])
      expect((result.items[0] as any).display_name).toBe('cipher-1')
    })

    test('the injected column is stripped from the response shape', async () => {
      const { engine, fakeDb } = setup([
        { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      ])
      const result = await engine.query('customers:customer_entity', {
        tenantId: 'tenant-a',
        fields: ['id', 'organization_id', 'display_name'],
        page: { page: 1, pageSize: 10 },
      })
      expect(selectedBaseColumns(fakeDb)).toContain('tenant_id')
      expect(Object.prototype.hasOwnProperty.call(result.items[0], 'tenant_id')).toBe(false)
      expect((result.items[0] as any).display_name).toBe('PLAINTEXT')
    })

    test('a caller that asked for tenant_id still gets it back', async () => {
      const { engine } = setup([
        { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      ])
      const result = await engine.query('customers:customer_entity', {
        tenantId: 'tenant-a',
        fields: ['id', 'tenant_id', 'display_name'],
        page: { page: 1, pageSize: 10 },
      })
      expect((result.items[0] as any).tenant_id).toBe('tenant-a')
    })

    test('an entity with no encryption map keeps its projection untouched', async () => {
      const { engine, fakeDb } = setup(
        [{ id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'plain-1' }],
        [],
      )
      await engine.query('customers:customer_entity', {
        tenantId: 'tenant-a',
        fields: ['id', 'display_name'],
        page: { page: 1, pageSize: 10 },
      })
      expect(selectedBaseColumns(fakeDb)).not.toContain('tenant_id')
    })
  })

  test('refuses each mismatching row independently within one page', async () => {
    const { engine, decryptCalls } = setup([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      { id: '2', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-2' },
      { id: '3', tenant_id: 'tenant-c', organization_id: 'org1', display_name: 'cipher-3' },
    ])
    const result = await engine.query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })
    expect(decryptCalls).toHaveLength(1)
    const byId = new Map((result.items as any[]).map((row) => [row.id, row.display_name]))
    expect(byId.get('1')).toBe('PLAINTEXT')
    expect(byId.get('2')).toBe('cipher-2')
    expect(byId.get('3')).toBe('cipher-3')
  })
})

describe('BasicQueryEngine all-of caller compatibility (#7996)', () => {
  test('the real query path dispatches JSONB role overlap and reuses its column metadata', async () => {
    const fakeDb = createFakeKysely({
      staff_team_members: [],
      custom_field_defs: [],
      'information_schema.columns': [
        { table_name: 'staff_team_members', column_name: 'id', data_type: 'uuid' },
        { table_name: 'staff_team_members', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'staff_team_members', column_name: 'role_ids', data_type: 'jsonb' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await engine.query('staff:staff_team_member', {
        tenantId: 'tenant-1', fields: ['id'], filters: { role_ids: { $overlap: ['role-1'] } },
      })
    }
    const calls = fakeDb._calls as Array<{ _ops: { table: string; selects: unknown[]; wheres: unknown[][] } }>
    const metadataCalls = calls.filter((call) => call._ops.table === 'information_schema.columns' && call._ops.selects.includes('data_type'))
    expect(metadataCalls).toHaveLength(1)
    const sqlNodes = calls.filter((call) => call._ops.table === 'staff_team_members')
      .flatMap((call) => call._ops.wheres.flat())
      .filter((value): value is { toOperationNode: () => unknown } => !!value && typeof value === 'object' && 'toOperationNode' in value)
      .map((value) => JSON.stringify(value.toOperationNode())).join('\n')
    expect(sqlNodes).toContain('?|')
    expect(sqlNodes).not.toContain(' && ')
    const metadataScope = metadataCalls[0]._ops.wheres.flat()
      .filter((value): value is { toOperationNode: () => unknown } => !!value && typeof value === 'object' && 'toOperationNode' in value)
      .map((value) => JSON.stringify(value.toOperationNode())).join('\n')
    expect(metadataScope).toContain('to_regclass')
  })

  test('the real custom-field query path uses separate value-row EXISTS for each all-of member', async () => {
    const fakeDb = createFakeKysely({
      users: [],
      custom_field_defs: [{ key: 'labels', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'select' }],
      'information_schema.columns': [{ table_name: 'users', column_name: 'id' }, { table_name: 'users', column_name: 'tenant_id' }],
    })
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )
    const tracked = engine as unknown as {
      applyCfValueExistsFilter: (builder: unknown, options: { key: string; op: string; value: unknown }) => unknown
    }
    const applyExists = jest.spyOn(tracked, 'applyCfValueExistsFilter')
    await engine.query('auth:user', {
      tenantId: 'tenant-1', fields: ['id'],
      filters: { $and: [{ 'cf:labels': { $overlap: ['alpha'] } }, { 'cf:labels': { $overlap: ['beta'] } }] },
    })
    const values = applyExists.mock.calls.map((call) => call[1])
    expect(values).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'labels', op: 'overlap', value: ['alpha'] }),
      expect.objectContaining({ key: 'labels', op: 'overlap', value: ['beta'] }),
    ]))
  })
})

describe('BasicQueryEngine cf ne/nin value-set routing (#10168)', () => {
  test.each([
    ['ne', { 'cf:labels': { $ne: 'a' } }, 'a'],
    ['nin', { 'cf:labels': { $nin: ['a', 'b'] } }, ['a', 'b']],
    ['ne inside an OR group', { $or: [{ 'cf:labels': { $ne: 'a' } }, { 'cf:labels': { $eq: 'z' } }] }, 'a'],
  ])('%s compiles to the value-set EXISTS on both the page and the count shape', async (_label, filters, value) => {
    const fakeDb = createFakeKysely({
      users: [],
      custom_field_defs: [{ key: 'labels', entity_id: 'auth:user', is_active: true, config_json: '{"multi":true}', kind: 'select' }],
      'information_schema.columns': [{ table_name: 'users', column_name: 'id' }, { table_name: 'users', column_name: 'tenant_id' }],
    })
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )
    const tracked = engine as unknown as {
      buildCfValueExistsExpression: (eb: unknown, options: { key: string; op: string; value: unknown }) => unknown
      applyColumnOp: (builder: unknown, column: unknown, op: string, value: unknown) => unknown
      buildColumnOpExpression: (eb: unknown, column: unknown, op: string, value: unknown) => unknown
    }
    const existsSpy = jest.spyOn(tracked, 'buildCfValueExistsExpression')
    const columnOpSpy = jest.spyOn(tracked, 'applyColumnOp')
    const columnExpressionSpy = jest.spyOn(tracked, 'buildColumnOpExpression')
    await engine.query('auth:user', { tenantId: 'tenant-1', fields: ['id', 'cf:labels'], filters })
    const op = Array.isArray(value) ? 'nin' : 'ne'
    const existsCalls = existsSpy.mock.calls.map((call) => call[1]).filter((options) => options.op === op)
    expect(existsCalls).toHaveLength(2)
    expect(existsCalls).toEqual([
      expect.objectContaining({ key: 'labels', op, value }),
      expect.objectContaining({ key: 'labels', op, value }),
    ])
    expect(columnOpSpy.mock.calls.filter((call) => call[2] === op)).toHaveLength(0)
    expect(columnExpressionSpy.mock.calls.filter((call) => call[2] === op)).toHaveLength(0)
  })
})

describe('BasicQueryEngine search-token schema mismatch retry', () => {
  const originalInstanceKey = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY

  beforeEach(() => {
    setSearchTokenStorageModeForTests(null)
    invalidateAllSearchTokenSchemaCaches()
    clearSearchTokenKeyCache()
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'test-engine-retry-instance-key'
  })

  afterEach(() => {
    if (originalInstanceKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = originalInstanceKey
    setSearchTokenStorageModeForTests(null)
    invalidateAllSearchTokenSchemaCaches()
    clearSearchTokenKeyCache()
    jest.restoreAllMocks()
  })

  function setupRetryHarness(options: {
    initialModeRow: { token_hash_type: string; has_shadow: boolean }
    onUsersExecute: (attempt: number, flipMode: (next: { token_hash_type: string; has_shadow: boolean }) => void) => void
  }) {
    let currentModeRow = options.initialModeRow
    let modeProbeCount = 0
    let userExecCount = 0

    const probeKysely = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(probeKysely.getExecutor(), 'executeQuery').mockImplementation(async () => {
      modeProbeCount += 1
      return { rows: [currentModeRow] }
    })

    const fakeDb = createFakeKysely({
      users: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }],
      search_tokens: [{ one: 1 }],
      search_token_entity_types: [{ id: 1, name: 'auth:user' }],
      search_token_fields: [{ id: 2, name: 'name' }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'name', data_type: 'text' },
      ],
    }) as any
    fakeDb.getExecutor = () => probeKysely.getExecutor()

    const origSelectFrom = fakeDb.selectFrom.bind(fakeDb)
    fakeDb.selectFrom = (tableArg: any) => {
      const builder = origSelectFrom(tableArg)
      if (builder._ops.table === 'users') {
        const origExecute = builder.execute.bind(builder)
        builder.execute = async () => {
          userExecCount += 1
          options.onUsersExecute(userExecCount, (next) => {
            currentModeRow = next
          })
          return origExecute()
        }
      }
      return builder
    }

    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )

    return {
      engine,
      getModeProbeCount: () => modeProbeCount,
      getUserExecCount: () => userExecCount,
    }
  }

  test('does not retry PG 22P02 when cached search-token storage mode is compact_v2', async () => {
    const { engine, getModeProbeCount, getUserExecCount } = setupRetryHarness({
      initialModeRow: { token_hash_type: 'bigint', has_shadow: false },
      onUsersExecute: () => {
        throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' })
      },
    })

    await expect(
      engine.query('auth:user', {
        tenantId: '00000000-0000-4000-8000-0000000000aa',
        fields: ['id', 'name'],
        filters: { name: { $ilike: '%Alice%' } },
      }),
    ).rejects.toThrow('invalid input syntax for type uuid')

    expect(getUserExecCount()).toBe(1)
    expect(getModeProbeCount()).toBe(1)
  })

  test('does not retry PG 42883 when re-detected storage mode is unchanged', async () => {
    const { engine, getModeProbeCount, getUserExecCount } = setupRetryHarness({
      initialModeRow: { token_hash_type: 'bigint', has_shadow: false },
      onUsersExecute: () => {
        throw Object.assign(new Error('operator does not exist: text = integer'), { code: '42883' })
      },
    })

    await expect(
      engine.query('auth:user', {
        tenantId: '00000000-0000-4000-8000-0000000000aa',
        fields: ['id', 'name'],
        filters: { name: { $ilike: '%Alice%' } },
      }),
    ).rejects.toThrow('operator does not exist')

    expect(getUserExecCount()).toBe(1)
    expect(getModeProbeCount()).toBe(2)
  })

  test('retries once when cached mode is legacy_v1_with_shadow and DB flips to compact_v2 on 22P02', async () => {
    const { engine, getModeProbeCount, getUserExecCount } = setupRetryHarness({
      initialModeRow: { token_hash_type: 'text', has_shadow: true },
      onUsersExecute: (attempt, flipMode) => {
        if (attempt === 1) {
          flipMode({ token_hash_type: 'bigint', has_shadow: false })
          throw Object.assign(new Error('invalid input syntax for type bigint'), { code: '22P02' })
        }
      },
    })

    const result = await engine.query('auth:user', {
      tenantId: '00000000-0000-4000-8000-0000000000aa',
      fields: ['id', 'name'],
      filters: { name: { $ilike: '%Alice%' } },
    })

    expect(result.items).toEqual([{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }])
    expect(getUserExecCount()).toBe(2)
    expect(getModeProbeCount()).toBe(2)
  })

  test('M5: retries once when mid-query live swap produces mixed observed modes (legacy_v1_with_shadow + compact_v2) across search sites', async () => {
    let modeProbeCount = 0
    let userExecCount = 0
    let searchTokensSelectCount = 0
    let clock = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => clock)

    const probeKysely = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(probeKysely.getExecutor(), 'executeQuery').mockImplementation(async () => {
      modeProbeCount += 1
      if (modeProbeCount === 1) {
        return { rows: [{ token_hash_type: 'text', has_shadow: true }] }
      }
      // Second probe (joined ilike site after TTL expiry) and catch forceRefresh observe compact_v2
      return { rows: [{ token_hash_type: 'bigint', has_shadow: false }] }
    })

    const fakeDb = createFakeKysely({
      users: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }],
      user_profiles: [{ id: '00000000-0000-4000-8000-000000000002', user_id: '00000000-0000-4000-8000-000000000001', bio: 'engineer' }],
      search_tokens: [{ one: 1 }],
      search_token_entity_types: [
        { id: 1, name: 'auth:user' },
        { id: 2, name: 'my_module:user_profile' },
      ],
      search_token_fields: [
        { id: 2, name: 'name' },
        { id: 3, name: 'bio' },
      ],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'name', data_type: 'text' },
        { table_name: 'user_profiles', column_name: 'id', data_type: 'uuid' },
        { table_name: 'user_profiles', column_name: 'user_id', data_type: 'uuid' },
        { table_name: 'user_profiles', column_name: 'bio', data_type: 'text' },
      ],
    }) as any
    fakeDb.getExecutor = () => probeKysely.getExecutor()

    const origSelectFrom = fakeDb.selectFrom.bind(fakeDb)
    fakeDb.selectFrom = (tableArg: any) => {
      const builder = origSelectFrom(tableArg)
      if (builder._ops.table === 'search_tokens') {
        searchTokensSelectCount += 1
        // After base site observed legacy_v1_with_shadow, advance clock past 5s TTL before joined site probes storage mode
        if (searchTokensSelectCount === 2) {
          clock += 10_000
        }
      }
      if (builder._ops.table === 'users') {
        const origExecute = builder.execute.bind(builder)
        builder.execute = async () => {
          userExecCount += 1
          if (userExecCount === 1) {
            throw Object.assign(new Error('invalid input syntax for type bigint'), { code: '22P02' })
          }
          return origExecute()
        }
      }
      return builder
    }

    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )

    const result = await engine.query('auth:user', {
      tenantId: '00000000-0000-4000-8000-0000000000aa',
      fields: ['id', 'name'],
      joins: [
        {
          alias: 'profile',
          table: 'user_profiles',
          entityId: 'my_module:user_profile',
          from: { field: 'id' },
          to: { field: 'user_id' },
        },
      ],
      filters: [
        { field: 'name', op: 'ilike', value: '%Alice%' },
        { field: 'profile.bio', op: 'ilike', value: '%engineer%' },
      ],
    })

    expect(result.items).toEqual([{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }])
    expect(userExecCount).toBe(2)
    expect(modeProbeCount).toBe(3)
  })

  test('M5: retries 42P01 when mixed observed modes include legacy_v1_with_shadow and compact_v2', async () => {
    let modeProbeCount = 0
    let userExecCount = 0
    let searchTokensSelectCount = 0
    let clock = 2_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => clock)

    const probeKysely = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(probeKysely.getExecutor(), 'executeQuery').mockImplementation(async () => {
      modeProbeCount += 1
      if (modeProbeCount === 1) {
        return { rows: [{ token_hash_type: 'text', has_shadow: true }] }
      }
      return { rows: [{ token_hash_type: 'bigint', has_shadow: false }] }
    })

    const fakeDb = createFakeKysely({
      users: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }],
      user_profiles: [{ id: '00000000-0000-4000-8000-000000000002', user_id: '00000000-0000-4000-8000-000000000001', bio: 'engineer' }],
      search_tokens: [{ one: 1 }],
      search_token_entity_types: [
        { id: 1, name: 'auth:user' },
        { id: 2, name: 'my_module:user_profile' },
      ],
      search_token_fields: [
        { id: 2, name: 'name' },
        { id: 3, name: 'bio' },
      ],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'name', data_type: 'text' },
        { table_name: 'user_profiles', column_name: 'id', data_type: 'uuid' },
        { table_name: 'user_profiles', column_name: 'user_id', data_type: 'uuid' },
        { table_name: 'user_profiles', column_name: 'bio', data_type: 'text' },
      ],
    }) as any
    fakeDb.getExecutor = () => probeKysely.getExecutor()

    const origSelectFrom = fakeDb.selectFrom.bind(fakeDb)
    fakeDb.selectFrom = (tableArg: any) => {
      const builder = origSelectFrom(tableArg)
      if (builder._ops.table === 'search_tokens') {
        searchTokensSelectCount += 1
        if (searchTokensSelectCount === 2) {
          clock += 10_000
        }
      }
      if (builder._ops.table === 'users') {
        const origExecute = builder.execute.bind(builder)
        builder.execute = async () => {
          userExecCount += 1
          if (userExecCount === 1) {
            throw Object.assign(new Error('relation "search_tokens_v2" does not exist'), { code: '42P01' })
          }
          return origExecute()
        }
      }
      return builder
    }

    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )

    const result = await engine.query('auth:user', {
      tenantId: '00000000-0000-4000-8000-0000000000aa',
      fields: ['id', 'name'],
      joins: [
        {
          alias: 'profile',
          table: 'user_profiles',
          entityId: 'my_module:user_profile',
          from: { field: 'id' },
          to: { field: 'user_id' },
        },
      ],
      filters: [
        { field: 'name', op: 'ilike', value: '%Alice%' },
        { field: 'profile.bio', op: 'ilike', value: '%engineer%' },
      ],
    })

    expect(result.items).toEqual([{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }])
    expect(userExecCount).toBe(2)
    expect(modeProbeCount).toBe(3)
  })

  test('M6a: invalidates search-token schema caches before rethrowing schema mismatch inside active tx', async () => {
    let inTx = true
    let modeProbeCount = 0
    let userExecCount = 0
    let currentModeRow = { token_hash_type: 'text', has_shadow: true }

    const probeKysely = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(probeKysely.getExecutor(), 'executeQuery').mockImplementation(async () => {
      modeProbeCount += 1
      return { rows: [currentModeRow] }
    })

    const fakeDb = createFakeKysely({
      users: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }],
      search_tokens: [{ one: 1 }],
      search_token_entity_types: [{ id: 1, name: 'auth:user' }],
      search_token_fields: [{ id: 2, name: 'name' }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'name', data_type: 'text' },
      ],
    }) as any
    fakeDb.getExecutor = () => probeKysely.getExecutor()
    Object.defineProperty(fakeDb, 'isTransaction', { get: () => inTx })

    const origSelectFrom = fakeDb.selectFrom.bind(fakeDb)
    fakeDb.selectFrom = (tableArg: any) => {
      const builder = origSelectFrom(tableArg)
      if (builder._ops.table === 'users') {
        const origExecute = builder.execute.bind(builder)
        builder.execute = async () => {
          userExecCount += 1
          if (userExecCount === 1) {
            currentModeRow = { token_hash_type: 'bigint', has_shadow: false }
            throw Object.assign(new Error('invalid input syntax for type bigint'), { code: '22P02' })
          }
          return origExecute()
        }
      }
      return builder
    }

    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )

    // Inside active tx: must NOT retry, must rethrow, and must invalidate storage-mode caches.
    await expect(
      engine.query('auth:user', {
        tenantId: '00000000-0000-4000-8000-0000000000aa',
        fields: ['id', 'name'],
        filters: { name: { $ilike: '%Alice%' } },
      }),
    ).rejects.toThrow('invalid input syntax for type bigint')
    expect(userExecCount).toBe(1)
    expect(modeProbeCount).toBe(1)

    // Next query outside the aborted tx MUST re-probe storage mode (cache was invalidated, not stale).
    inTx = false
    const recovered = await engine.query('auth:user', {
      tenantId: '00000000-0000-4000-8000-0000000000aa',
      fields: ['id', 'name'],
      filters: { name: { $ilike: '%Alice%' } },
    })
    expect(recovered.items).toEqual([{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice' }])
    expect(userExecCount).toBe(2)
    expect(modeProbeCount).toBe(2)
  })
})

describe('BasicQueryEngine plaintext CF bypass (M3) and CRM parent fallback (Low-6)', () => {
  const prevUseIlike = process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION
  const prevInstanceKey = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
  let prevSearchConfigs: ReturnType<typeof getSearchModuleConfigs>

  beforeEach(() => {
    prevSearchConfigs = getSearchModuleConfigs()
    clearSearchFieldPolicyCache()
    clearSearchTokenPresenceCache()
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    clearEncryptedLikeFieldsCache()
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'test-m3-low6-instance-key'
  })

  afterEach(() => {
    registerSearchModuleConfigs(prevSearchConfigs)
    clearSearchFieldPolicyCache()
    if (prevUseIlike === undefined) delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
    else process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = prevUseIlike
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
    if (prevInstanceKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = prevInstanceKey
    clearEncryptedLikeFieldsCache()
    jest.restoreAllMocks()
  })

  test('M3: bypasses search_tokens for plaintext enum/literal cf:* filters even when OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=true', async () => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'auth:user',
            fieldPolicy: {
              enumFields: ['cf:tier', 'cf:secret_tier'],
            },
          },
        ],
      },
    ])
    clearSearchFieldPolicyCache()

    const fakeDb = createFakeKysely({
      users: [{ id: 'u1', tenant_id: 't1' }],
      search_tokens: [{ one: 1 }],
      custom_field_defs: [
        { key: 'tier', entity_id: 'auth:user', is_active: true, config_json: '{}', kind: 'text', tenant_id: 't1' },
        {
          key: 'secret_tier',
          entity_id: 'auth:user',
          is_active: true,
          config_json: JSON.stringify({ encrypted: true }),
          kind: 'text',
          tenant_id: 't1',
        },
      ],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'users', column_name: 'id', data_type: 'uuid' },
        { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
    )
    const applyTokensSpy = jest.spyOn(engine as unknown as { applySearchTokens: (...args: unknown[]) => unknown }, 'applySearchTokens')

    // Plaintext enum cf:tier MUST bypass search_tokens even with useIlikeForNonEncryptedFields=true
    await engine.query('auth:user', {
      tenantId: 't1',
      fields: ['id', 'cf:tier'],
      filters: { 'cf:tier': { $ilike: '%enterprise%' } },
    })
    expect(applyTokensSpy).not.toHaveBeenCalled()

    // Encrypted cf:secret_tier MUST still route through search_tokens
    await engine.query('auth:user', {
      tenantId: 't1',
      fields: ['id', 'cf:secret_tier'],
      filters: { 'cf:secret_tier': { $ilike: '%enterprise%' } },
    })
    expect(applyTokensSpy).toHaveBeenCalled()
  })

  test('Low-6: falls back to customers:customer_entity encrypted fields when search configs are unregistered', async () => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    registerSearchModuleConfigs([])
    clearSearchFieldPolicyCache()

    const getEncryptedFieldNames = jest.fn(async (entityId: string) => {
      if (entityId === 'customers:customer_entity') return ['display_name']
      return []
    })

    const fakeDb = createFakeKysely({
      customer_person_profiles: [{ id: 'p1', tenant_id: 't1', display_name: 'enc:abc' }],
      search_tokens: [{ one: 1 }],
      'information_schema.tables': [{ table_name: 'search_tokens' }],
      'information_schema.columns': [
        { table_name: 'customer_person_profiles', column_name: 'id', data_type: 'uuid' },
        { table_name: 'customer_person_profiles', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'customer_person_profiles', column_name: 'display_name', data_type: 'text' },
      ],
    })
    const engine = new BasicQueryEngine(
      {} as ConstructorParameters<typeof BasicQueryEngine>[0],
      (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
      () => ({ getEncryptedFieldNames }),
    )
    const applyTokensSpy = jest.spyOn(engine as unknown as { applySearchTokens: (...args: unknown[]) => unknown }, 'applySearchTokens')

    await engine.query('customers:customer_person_profile', {
      tenantId: 't1',
      fields: ['id', 'display_name'],
      filters: { display_name: { $ilike: '%Alice%' } },
    })

    expect(getEncryptedFieldNames).toHaveBeenCalledWith('customers:customer_person_profile', 't1', null, {
      ignoreRuntimeHealth: true,
    })
    expect(getEncryptedFieldNames).toHaveBeenCalledWith('customers:customer_entity', 't1', null, {
      ignoreRuntimeHealth: true,
    })
    expect(applyTokensSpy).toHaveBeenCalled()
  })

  test('Major-4: prepares compact_v2 context for non-base entity_indexes.doc $ilike when useIlikeForNonEncryptedFields=true', async () => {
    const prevIlike = process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
    const prevFallbackKey = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'compact-doc-filter-secret'
    setSearchTokenStorageModeForTests('compact_v2')
    clearSearchFieldPolicyCache()

    try {
      const fakeDb = createFakeKysely({
        users: [],
        search_tokens: [{ one: 1 }],
        search_token_entity_types: [{ id: 17, name: 'auth:user' }],
        search_token_fields: [{ id: 29, name: 'custom_doc_field' }],
        'information_schema.tables': [{ table_name: 'search_tokens' }],
        'information_schema.columns': [
          { table_name: 'users', column_name: 'id', data_type: 'uuid' },
          { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
        ],
      })
      const dek = Buffer.alloc(32, 7).toString('base64')
      const engine = new BasicQueryEngine(
        {} as ConstructorParameters<typeof BasicQueryEngine>[0],
        (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => [],
          getReadDeks: async () => [{ tenantId: 't1', key: dek }],
        }),
      )
      const applyTokensSpy = jest.spyOn(engine as unknown as { applySearchTokens: (...args: unknown[]) => unknown }, 'applySearchTokens')

      await engine.query('auth:user', {
        tenantId: 't1',
        fields: ['id'],
        filters: { custom_doc_field: { $ilike: '%needle%' } },
      })

      expect(applyTokensSpy).toHaveBeenCalled()
      for (const call of applyTokensSpy.mock.calls) {
        const callOpts = call[1] as {
          compactContext?: { storageMode?: string; entityTypeIds?: Map<string, number>; fieldIds?: Map<string, number> } | null
        }
        expect(callOpts?.compactContext).toBeTruthy()
        expect(callOpts?.compactContext?.storageMode).toBe('compact_v2')
        expect(callOpts?.compactContext?.entityTypeIds?.get('auth:user')).toBe(17)
        expect(callOpts?.compactContext?.fieldIds?.get('custom_doc_field')).toBe(29)
      }
    } finally {
      if (prevIlike === undefined) delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
      else process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = prevIlike
      if (prevFallbackKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      else process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = prevFallbackKey
    }
  })

  test('Major-5: resolveCustomFieldSearchMeta filters deleted_at IS NULL and scopes to orgScope via selectDefinitionForRecord', async () => {
    const prevEnc = process.env.TENANT_DATA_ENCRYPTION
    const prevIlike = process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'auth:user',
            fieldPolicy: {
              enumFields: ['cf:tier'],
            },
          },
        ],
      },
    ])
    clearSearchFieldPolicyCache()

    try {
      const fakeDb = createFakeKysely({
        users: [{ id: 'u1', tenant_id: 't1', organization_id: 'org-a' }],
        search_tokens: [{ one: 1 }],
        custom_field_defs: [
          {
            key: 'tier',
            entity_id: 'auth:user',
            is_active: true,
            config_json: JSON.stringify({ encrypted: false }),
            kind: 'text',
            organization_id: 'org-a',
            tenant_id: 't1',
          },
          {
            key: 'tier',
            entity_id: 'auth:user',
            is_active: true,
            config_json: JSON.stringify({ encrypted: true }),
            kind: 'multiline',
            organization_id: 'org-b',
            tenant_id: 't1',
          },
        ],
        'information_schema.tables': [{ table_name: 'search_tokens' }],
        'information_schema.columns': [
          { table_name: 'users', column_name: 'id', data_type: 'uuid' },
          { table_name: 'users', column_name: 'tenant_id', data_type: 'uuid' },
          { table_name: 'users', column_name: 'organization_id', data_type: 'uuid' },
        ],
      })
      const engine = new BasicQueryEngine(
        {} as ConstructorParameters<typeof BasicQueryEngine>[0],
        (() => fakeDb) as unknown as NonNullable<ConstructorParameters<typeof BasicQueryEngine>[1]>,
      )
      const applyTokensSpy = jest.spyOn(engine as unknown as { applySearchTokens: (...args: unknown[]) => unknown }, 'applySearchTokens')

      // Org A has plaintext tier -> bypasses search_tokens even though Org B encrypts tier
      await engine.query('auth:user', {
        tenantId: 't1',
        organizationId: 'org-a',
        fields: ['id', 'cf:tier'],
        filters: { 'cf:tier': { $ilike: '%enterprise%' } },
      })
      expect(applyTokensSpy).not.toHaveBeenCalled()

      const cfDefsCall = fakeDb._calls.find((c: any) => c._ops.table === 'custom_field_defs')
      expect(cfDefsCall).toBeDefined()
      expect(cfDefsCall._ops.wheres).toContainEqual(['deleted_at', 'is', null])

      // Org B has encrypted tier -> routes through search_tokens
      await engine.query('auth:user', {
        tenantId: 't1',
        organizationId: 'org-b',
        fields: ['id', 'cf:tier'],
        filters: { 'cf:tier': { $ilike: '%enterprise%' } },
      })
      expect(applyTokensSpy).toHaveBeenCalled()
    } finally {
      if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEnc
      if (prevIlike === undefined) delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
      else process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = prevIlike
    }
  })
})

describe('BasicQueryEngine $accentSearch and preferredSearchOrder (#13726)', () => {
  const PRODUCT_COLUMNS = {
    catalog_products: [
      'id',
      'tenant_id',
      'organization_id',
      'deleted_at',
      'is_active',
      'title',
      'subtitle',
      'description',
      'sku',
      'handle',
    ],
  }

  beforeEach(() => {
    clearColumnExistsCache()
  })

  it('compiles $accentSearch in both data and count queries with qualified table columns and bound parameter', async () => {
    const capture = createCaptureDb({ columns: PRODUCT_COLUMNS })
    const em = {
      getMetadata: () => ({ find: () => ({ tableName: 'catalog_products' }) }),
    } as any
    const engine = new BasicQueryEngine(em, () => capture.db as any)

    await engine.query('catalog:catalog_product', {
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
      fields: ['id', 'title', 'sku'],
      filters: {
        $and: [
          { $accentSearch: { columns: ['title', 'subtitle', 'description', 'sku', 'handle'], term: 'Huśtawka %_' } },
          { is_active: true },
        ],
      },
      preferredSearchOrder: {
        columns: ['title', 'sku'],
        term: 'Huśtawka %_',
        tiebreakColumn: 'title',
      },
      page: { page: 1, pageSize: 20 },
    })

    const statements = capture.queries
    const dataStmt = statements.find((s) => s.sql.includes('from "catalog_products"') && s.sql.includes('order by'))
    const countStmt = statements.find((s) => s.sql.includes('as "om_count_probe"'))
    expect(dataStmt).toBeDefined()
    expect(countStmt).toBeDefined()

    const expectedExpr = `${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("catalog_products"."title", '') || ' ' || coalesce("catalog_products"."subtitle", '') || ' ' || coalesce("catalog_products"."description", '') || ' ' || coalesce("catalog_products"."sku", '') || ' ' || coalesce("catalog_products"."handle", ''))`
    expect(dataStmt!.sql).toContain(expectedExpr)
    expect(dataStmt!.sql).toContain(`order by case when lower(coalesce("catalog_products"."title", '')) =`)
    expect(dataStmt!.sql).toContain(`coalesce("catalog_products"."title", '') asc, "catalog_products"."id" asc`)
    expect(dataStmt!.parameters).toContain('Huśtawka %_')
    expect(dataStmt!.parameters).toContain('huśtawka %_')

    expect(countStmt!.sql).toContain(expectedExpr)
    expect(countStmt!.parameters).toContain('Huśtawka %_')
  })

  it('supports $accentSearch inside $or disjuncts', async () => {
    const capture = createCaptureDb({ columns: PRODUCT_COLUMNS })
    const em = {
      getMetadata: () => ({ find: () => ({ tableName: 'catalog_products' }) }),
    } as any
    const engine = new BasicQueryEngine(em, () => capture.db as any)

    await engine.query('catalog:catalog_product', {
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
      fields: ['id', 'title'],
      filters: {
        $or: [
          { $accentSearch: { columns: ['title', 'sku'], term: 'chair' } },
          { sku: { $eq: 'EXACT-1' } },
        ],
      },
    })

    const dataStmt = capture.queries.find((s) => s.sql.includes('from "catalog_products"') && !s.sql.includes('om_count_probe'))
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain(`${IMMUTABLE_UNACCENT_FUNCTION}(coalesce("catalog_products"."title", '') || ' ' || coalesce("catalog_products"."sku", '')) ilike`)
    expect(dataStmt!.parameters).toEqual(expect.arrayContaining(['chair', 'EXACT-1']))
  })

  it('rejects unknown or SQL-injection columns in $accentSearch (fail closed with TypeError)', async () => {
    const capture = createCaptureDb({ columns: PRODUCT_COLUMNS })
    const em = {
      getMetadata: () => ({ find: () => ({ tableName: 'catalog_products' }) }),
    } as any
    const engine = new BasicQueryEngine(em, () => capture.db as any)

    await expect(
      engine.query('catalog:catalog_product', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationId: '00000000-0000-4000-8000-000000000002',
        filters: { $accentSearch: { columns: ['title', 'does_not_exist'], term: 'abc' } },
      }),
    ).rejects.toThrow(TypeError)

    await expect(
      engine.query('catalog:catalog_product', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationId: '00000000-0000-4000-8000-000000000002',
        filters: { $accentSearch: { columns: ['title"); drop table users; --'], term: 'abc' } },
      }),
    ).rejects.toThrow(TypeError)
  })
})
