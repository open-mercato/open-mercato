/**
 * Regression unit coverage for #11862: every search-token filter path in
 * HybridQueryEngine must compile to an uncorrelated `<recordIdColumn>::text in
 * (select <alias>.entity_id ...)` subquery with index-friendly `tenant_id`
 * predicates (`=` / `is null`), never a per-row correlated `EXISTS`.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { hashToken } from '@open-mercato/shared/lib/search/tokenize'
import {
  invalidateAllSearchTokenSchemaCaches,
  setSearchTokenStorageModeForTests,
} from '@open-mercato/shared/lib/search/storageMode'
import {
  getActiveSearchTokenProvider,
  registerDefaultSearchTokenProviderFactory,
  resetSearchTokenProviderRegistryForTests,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { HybridQueryEngine } from '../lib/engine'

const database = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const entity = 'customers:customer_entity'
const hybrid = new HybridQueryEngine(
  { getKysely: () => database } as unknown as EntityManager,
  {} as never,
) as any

function makeSearchRuntime(overrides: Record<string, unknown> = {}) {
  let seq = 0
  return {
    enabled: true,
    config: {
      enabled: true,
      minTokenLength: 3,
      enablePartials: true,
      hashAlgorithm: 'sha256' as const,
      storeRawTokens: false,
      blocklistedFields: [],
      useIlikeForNonEncryptedFields: false,
    },
    tenantId: 'tenant-1',
    organizationScope: { ids: ['org-1'], includeNull: false },
    searchSources: [{ entity, recordIdColumn: 'b.id' }],
    mintAlias: () => `st_${seq++}`,
    encryptedFields: null,
    knownEncryptedFields: new Set(['primary_email', 'cf:notes']),
    ...overrides,
  }
}

function assertUncorrelatedSearchTokensSql(sqlText: string, outerColSql: string, tenantMode: 'eq' | 'null' = 'eq') {
  expect(sqlText).toContain(`${outerColSql}::text in (select "st_`)
  expect(sqlText).not.toContain('exists (select 1')
  expect(sqlText).not.toContain('is not distinct from')
  if (tenantMode === 'eq') {
    expect(sqlText).toMatch(/"st_\d+"\."tenant_id" = \$\d+/)
  } else {
    expect(sqlText).toMatch(/"st_\d+"\."tenant_id" is null/)
  }
  expect(sqlText).toMatch(/group by "st_\d+"\."entity_id"/)
  expect(sqlText).toMatch(/having count\(distinct "st_\d+"\."token_hash"\) >= \$\d+/)

  // Verify no inner search_tokens subquery references the outer recordIdColumn.
  const subqueryStarts = Array.from(sqlText.matchAll(/::text in \(select /g)).map((m) => m.index!)
  expect(subqueryStarts.length).toBeGreaterThan(0)
  for (const start of subqueryStarts) {
    const afterStart = sqlText.slice(start + '::text in ('.length)
    // Walk balanced parentheses to isolate the exact subquery text.
    let depth = 1
    let end = 0
    for (let i = 0; i < afterStart.length; i++) {
      if (afterStart[i] === '(') depth++
      else if (afterStart[i] === ')') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    const subSql = afterStart.slice(0, end)
    expect(subSql).not.toContain(outerColSql)
  }
}

describe('HybridQueryEngine uncorrelated search_tokens predicates (#11862)', () => {
  test('applySearchTokens emits uncorrelated IN subquery with = tenant predicate', () => {
    const base = database.selectFrom('customer_entities as b').select('b.id')
    const rt = makeSearchRuntime()
    const { applied, builder } = hybrid.applySearchTokens(base, {
      entity,
      field: 'primary_email',
      hashes: ['h1', 'h2'],
      recordIdColumn: 'b.id',
      tenantId: rt.tenantId,
      organizationScope: rt.organizationScope,
      mintAlias: rt.mintAlias,
    })
    expect(applied).toBe(true)
    const compiled = builder.compile()
    assertUncorrelatedSearchTokensSql(compiled.sql, '"b"."id"', 'eq')
  })

  test('applySearchTokens emits IS NULL when tenantId is null', () => {
    const base = database.selectFrom('customer_entities as b').select('b.id')
    const rt = makeSearchRuntime({ tenantId: null })
    const { applied, builder } = hybrid.applySearchTokens(base, {
      entity,
      field: 'primary_email',
      hashes: ['h1'],
      recordIdColumn: 'b.id',
      tenantId: null,
      organizationScope: null,
      mintAlias: rt.mintAlias,
    })
    expect(applied).toBe(true)
    assertUncorrelatedSearchTokensSql(builder.compile().sql, '"b"."id"', 'null')
  })

  test('buildMultiSourceSearchExists emits OR of uncorrelated IN subqueries with distinct aliases', () => {
    const rt = makeSearchRuntime()
    const query = database
      .selectFrom('customer_entities as b')
      .leftJoin('entity_indexes as ei0', 'ei0.entity_id', 'b.id')
      .leftJoin('entity_indexes as ei1', 'ei1.entity_id', 'b.id')
      .select('b.id')
      .where((eb) =>
        hybrid.buildMultiSourceSearchExists(
          eb,
          [
            { alias: 'ei0', entityId: 'customers:customer_entity' },
            { alias: 'ei1', entityId: 'customers:customer_person_profile' },
          ],
          'cf:notes',
          ['h1', 'h2'],
          rt,
        ),
      )
      .compile()
    assertUncorrelatedSearchTokensSql(query.sql, '"ei0"."entity_id"', 'eq')
    assertUncorrelatedSearchTokensSql(query.sql, '"ei1"."entity_id"', 'eq')
    expect(query.sql).toContain('"search_tokens" as "st_0"')
    expect(query.sql).toContain('"search_tokens" as "st_1"')
  })

  test('applyCfFilterFromAlias emits uncorrelated IN subquery on alias.entity_id', () => {
    const rt = makeSearchRuntime()
    const base = database
      .selectFrom('customer_entities as b')
      .leftJoin('entity_indexes as ei', 'ei.entity_id', 'b.id')
      .select('b.id')
    const compiled = hybrid
      .applyCfFilterFromAlias(base, 'ei', entity, 'cf:notes', 'ilike', '%elar dell%', rt)
      .compile()
    assertUncorrelatedSearchTokensSql(compiled.sql, '"ei"."entity_id"', 'eq')
  })

  test('applyIndexDocFilterFromAlias emits uncorrelated IN subquery on recordIdColumn', () => {
    const rt = makeSearchRuntime()
    const base = database
      .selectFrom('customer_entities as b')
      .leftJoin('entity_indexes as ei', 'ei.entity_id', 'b.id')
      .select('b.id')
    const compiled = hybrid
      .applyIndexDocFilterFromAlias(base, 'ei', entity, 'primary_email', 'ilike', '%elar dell%', 'b.id', rt)
      .compile()
    assertUncorrelatedSearchTokensSql(compiled.sql, '"b"."id"', 'eq')
  })

  test('buildBaseFilterExpression emits uncorrelated IN subqueries across OR sources', () => {
    const rt = makeSearchRuntime({
      searchSources: [
        { entity: 'customers:customer_entity', recordIdColumn: 'b.id' },
        { entity: 'customers:customer_person_profile', recordIdColumn: 'p.id' },
      ],
    })
    const compiled = database
      .selectFrom('customer_entities as b')
      .leftJoin('customer_people as p', 'p.entity_id', 'b.id')
      .select('b.id')
      .where((eb) =>
        hybrid.buildBaseFilterExpression(
          eb,
          { field: 'primary_email', op: 'ilike', value: '%elar dell%' },
          (name: string) => name,
          (col: string) => `b.${col}`,
          entity,
          rt,
        ),
      )
      .compile()
    assertUncorrelatedSearchTokensSql(compiled.sql, '"b"."id"', 'eq')
    assertUncorrelatedSearchTokensSql(compiled.sql, '"p"."id"', 'eq')
    expect(compiled.sql).toContain('"search_tokens" as "st_0"')
    expect(compiled.sql).toContain('"search_tokens" as "st_1"')
  })

  test('applyColumnFilter emits uncorrelated IN subquery for base and join filters', () => {
    const rt = makeSearchRuntime()
    const base = database.selectFrom('customer_entities as b').select('b.id')
    const compiled = hybrid
      .applyColumnFilter(
        base,
        'b.primary_email',
        { field: 'primary_email', op: 'ilike', value: '%elar dell%' },
        { ...rt, entity, field: 'primary_email', recordIdColumn: 'b.id' },
      )
      .compile()
    expect(compiled.sql).toContain('"b"."id"::text in (select "st_')
    assertUncorrelatedSearchTokensSql(compiled.sql, '"b"."id"', 'eq')
  })

  test('uses tokenizeStrictQuery: Lina emits 1 hash and lin lina adapts to enablePartials', () => {
    const partialRt = makeSearchRuntime()
    const exactRt = makeSearchRuntime({
      config: { ...makeSearchRuntime().config, enablePartials: false },
    })
    const linaHash = hashToken('lina', partialRt.config)
    const linHash = hashToken('lin', partialRt.config)
    const base = database.selectFrom('customer_entities as b').select('b.id')

    // applyColumnFilter: 'Lina' -> only hashToken('lina'), no 'lin'
    const colLina = hybrid
      .applyColumnFilter(
        base,
        'b.primary_email',
        { field: 'primary_email', op: 'ilike', value: '%Lina%' },
        { ...partialRt, entity, field: 'primary_email', recordIdColumn: 'b.id' },
      )
      .compile()
    expect(colLina.parameters).toContain(linaHash)
    expect(colLina.parameters).not.toContain(linHash)
    expect(colLina.parameters.at(-1)).toBe(1)

    // applyColumnFilter: 'lin lina' with enablePartials: true -> 1 hash
    const colLinLinaPartial = hybrid
      .applyColumnFilter(
        base,
        'b.primary_email',
        { field: 'primary_email', op: 'ilike', value: '%lin lina%' },
        { ...partialRt, entity, field: 'primary_email', recordIdColumn: 'b.id' },
      )
      .compile()
    expect(colLinLinaPartial.parameters).toContain(linaHash)
    expect(colLinLinaPartial.parameters).not.toContain(linHash)
    expect(colLinLinaPartial.parameters.at(-1)).toBe(1)

    // applyColumnFilter: 'lin lina' with enablePartials: false -> 2 hashes
    const colLinLinaExact = hybrid
      .applyColumnFilter(
        base,
        'b.primary_email',
        { field: 'primary_email', op: 'ilike', value: '%lin lina%' },
        { ...exactRt, entity, field: 'primary_email', recordIdColumn: 'b.id' },
      )
      .compile()
    expect(colLinLinaExact.parameters).toContain(hashToken('lin', exactRt.config))
    expect(colLinLinaExact.parameters).toContain(hashToken('lina', exactRt.config))
    expect(colLinLinaExact.parameters.at(-1)).toBe(2)

    // applyCfFilterFromAlias & buildBaseFilterExpression: 'Lina' -> 1 hash
    const joinedBase = database
      .selectFrom('customer_entities as b')
      .leftJoin('entity_indexes as ei', 'ei.entity_id', 'b.id')
      .select('b.id')
    const cfLina = hybrid
      .applyCfFilterFromAlias(joinedBase, 'ei', entity, 'cf:notes', 'ilike', '%Lina%', partialRt)
      .compile()
    expect(cfLina.parameters).toContain(linaHash)
    expect(cfLina.parameters).not.toContain(linHash)
    expect(cfLina.parameters.at(-1)).toBe(1)

    const orLina = database
      .selectFrom('customer_entities as b')
      .select('b.id')
      .where((eb) =>
        hybrid.buildBaseFilterExpression(
          eb,
          { field: 'primary_email', op: 'ilike', value: '%Lina%' },
          (name: string) => name,
          (col: string) => `b.${col}`,
          entity,
          partialRt,
        ),
      )
      .compile()
    expect(orLina.parameters).toContain(linaHash)
    expect(orLina.parameters).not.toContain(linHash)
    expect(orLina.parameters.at(-1)).toBe(1)
  })
})

describe('HybridQueryEngine hoisted homogeneous $or search-token semi-join', () => {
  const variantEntity = 'catalog:catalog_product_variant'
  const testKey = { key: Buffer.alloc(32, 7), keyVersion: 1, scope: 'tenant' as const, domain: 'plaintext' as const }

  function makeCompactRuntime(overrides: Record<string, unknown> = {}) {
    let seq = 0
    return {
      enabled: true,
      config: {
        enabled: true,
        minTokenLength: 3,
        enablePartials: true,
        hashAlgorithm: 'sha256' as const,
        storeRawTokens: false,
        blocklistedFields: [],
        useIlikeForNonEncryptedFields: false,
      },
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationScope: { ids: ['00000000-0000-4000-8000-000000000010'], includeNull: false },
      searchSources: [{ entity: variantEntity, recordIdColumn: 'b.id' }],
      mintAlias: () => `st_${seq++}`,
      encryptedFields: null,
      knownEncryptedFields: new Set<string>(),
      baseIdIsUuid: true,
      sourceIdIsUuid: new Map<string, boolean>([['b.id', true]]),
      compactContext: {
        storageMode: 'compact_v2' as const,
        entityTypeIds: new Map([[variantEntity, 42]]),
        fieldIds: new Map([
          ['name', 10],
          ['sku', 11],
          ['barcode', 12],
          ['display_name', 20],
          ['primary_email', 21],
        ]),
        readKeys: [testKey],
      },
      ...overrides,
    }
  }

  test('hoists homogeneous plaintext $or into one top-level b.id IN (...) + separate narrowing OR (single-word and multi-word)', () => {
    const groups = [
      { base: [{ field: 'name', op: 'ilike', value: '%alpha beta%' }], cf: [] },
      { base: [{ field: 'sku', op: 'ilike', value: '%alpha beta%' }], cf: [] },
      { base: [{ field: 'barcode', op: 'ilike', value: '%alpha beta%' }], cf: [] },
    ]
    const rt = makeCompactRuntime()
    const base = database.selectFrom('catalog_product_variants as b').select('b.id')
    const hoisted = hybrid.tryApplyHoistedOrSearchTokens(
      base,
      groups,
      (name: string) => name,
      (col: string) => `b.${col}`,
      variantEntity,
      rt,
    )
    expect(hoisted).not.toBeNull()
    const compiled = hoisted.compile()

    // Exactly ONE search_tokens subquery, hoisted at top level
    const subqueryMatches = compiled.sql.match(/from "search_tokens"/g) ?? []
    expect(subqueryMatches).toHaveLength(1)
    expect(compiled.sql).toContain('"b"."id" in (select "st_0"."entity_id" from "search_tokens" as "st_0"')
    expect(compiled.sql).toContain('"st_0"."field" = any($')
    expect(compiled.sql).toContain('::int[])')
    expect(compiled.sql).toContain('group by "st_0"."entity_id", "st_0"."field"')
    expect(compiled.parameters).toContainEqual([10, 11, 12])

    // Narrowing OR sits separately as top-level AND (... or ... or ...) with no nested IN subqueries
    const [, narrowingPart] = compiled.sql.split(') and (')
    expect(narrowingPart).toBeDefined()
    expect(narrowingPart).toContain('normalize(("b"."name")::text, NFKD)')
    expect(narrowingPart).toContain('normalize(("b"."sku")::text, NFKD)')
    expect(narrowingPart).toContain('normalize(("b"."barcode")::text, NFKD)')
    expect(narrowingPart).not.toContain('search_tokens')
    expect(narrowingPart).not.toContain(' in (select ')

    // Single-word uses SELECT DISTINCT without GROUP BY
    const singleWordGroups = [
      { base: [{ field: 'name', op: 'ilike', value: '%jacket%' }], cf: [] },
      { base: [{ field: 'sku', op: 'ilike', value: '%jacket%' }], cf: [] },
      { base: [{ field: 'barcode', op: 'ilike', value: '%jacket%' }], cf: [] },
    ]
    const singleCompiled = hybrid
      .tryApplyHoistedOrSearchTokens(
        base,
        singleWordGroups,
        (name: string) => name,
        (col: string) => `b.${col}`,
        variantEntity,
        makeCompactRuntime(),
      )
      .compile()
    expect(singleCompiled.sql.match(/from "search_tokens"/g)).toHaveLength(1)
    expect(singleCompiled.sql).toContain('"b"."id" in (select distinct "st_0"."entity_id" from "search_tokens" as "st_0"')
    expect(singleCompiled.sql).not.toContain('group by')
  })

  test('hoists homogeneous encrypted $or (narrowing.length === 0) into a single top-level b.id IN (...) with no inner OR', () => {
    const rt = makeCompactRuntime({
      knownEncryptedFields: new Set(['display_name', 'primary_email']),
    })
    const groups = [
      { base: [{ field: 'display_name', op: 'ilike', value: '%alpha beta%' }], cf: [] },
      { base: [{ field: 'primary_email', op: 'ilike', value: '%alpha beta%' }], cf: [] },
    ]
    const base = database.selectFrom('customer_entities as b').select('b.id')
    const hoisted = hybrid.tryApplyHoistedOrSearchTokens(
      base,
      groups,
      (name: string) => name,
      (col: string) => `b.${col}`,
      variantEntity,
      rt,
    )
    expect(hoisted).not.toBeNull()
    const compiled = hoisted.compile()

    expect(compiled.sql.match(/from "search_tokens"/g)).toHaveLength(1)
    expect(compiled.sql).toContain('"b"."id" in (select "st_0"."entity_id" from "search_tokens" as "st_0"')
    expect(compiled.sql).toContain('"st_0"."field" = any($')
    expect(compiled.sql).toContain('group by "st_0"."entity_id", "st_0"."field"')
    expect(compiled.sql).not.toContain('normalize(')
    expect(compiled.sql).not.toContain(' or ')
    expect(compiled.parameters).toContainEqual([20, 21])
  })

  test('does NOT hoist mixed, unequal, policy-bypassed, or non-eligible $or groups', () => {
    const base = database.selectFrom('catalog_product_variants as b').select('b.id')
    const resolveCol = (name: string) => name
    const qualify = (col: string) => `b.${col}`

    // 1. Mixed op: ilike OR eq
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] },
          { base: [{ field: 'status', op: 'eq', value: 'active' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 2. Mixed base + cf:
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] },
          { base: [], cf: [{ field: 'cf:tag', op: 'ilike', value: '%alpha%' }] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 3. Different search terms per branch
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] },
          { base: [{ field: 'sku', op: 'ilike', value: '%beta%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 4. Same token but different narrowing patterns ('2026-08' vs '2026-01')
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%2026-08%' }], cf: [] },
          { base: [{ field: 'sku', op: 'ilike', value: '%2026-01%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 5. Mixed encrypted + plaintext
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] },
          { base: [{ field: 'primary_email', op: 'ilike', value: '%alpha%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime({ knownEncryptedFields: new Set(['primary_email']) }),
      ),
    ).toBeNull()

    // 6. One branch bypassed by plaintext policy
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] },
          { base: [{ field: 'sku', op: 'ilike', value: '%alpha%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime({
          fieldPolicy: {
            enumFields: new Set<string>(),
            literalSearchFields: new Set(['sku']),
            longTextFields: new Set<string>(),
          },
        }),
      ),
    ).toBeNull()

    // 7. Joined predicate present on a group
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [], predicate: sql<boolean>`true` },
          { base: [{ field: 'sku', op: 'ilike', value: '%alpha%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 8. Single disjunct (< 2)
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [{ base: [{ field: 'name', op: 'ilike', value: '%alpha%' }], cf: [] }],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime(),
      ),
    ).toBeNull()

    // 9. Different isLongTextRuntimeField producing different token sets ('lin lina' -> ['lin','lina'] vs ['lina'])
    expect(
      hybrid.tryApplyHoistedOrSearchTokens(
        base,
        [
          { base: [{ field: 'name', op: 'ilike', value: '%lin lina%' }], cf: [] },
          { base: [{ field: 'sku', op: 'ilike', value: '%lin lina%' }], cf: [] },
        ],
        resolveCol,
        qualify,
        variantEntity,
        makeCompactRuntime({
          fieldPolicy: {
            enumFields: new Set<string>(),
            literalSearchFields: new Set<string>(),
            longTextFields: new Set(['name']),
          },
        }),
      ),
    ).toBeNull()
  })

  test('HybridQueryEngine.query applies the identical hoisted predicate to both COUNT(*) and SELECT', async () => {
    const prevKey = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    invalidateAllSearchTokenSchemaCaches()
    setSearchTokenStorageModeForTests('compact_v2')

    const executedSql: string[] = []
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        const q = compiledQuery.sql
        executedSql.push(q)
        if (q.includes('"information_schema"."tables"')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('"information_schema"."columns"')) {
          return {
            rows: [
              { column_name: 'id', data_type: 'uuid' },
              { column_name: 'tenant_id', data_type: 'uuid' },
              { column_name: 'organization_id', data_type: 'uuid' },
              { column_name: 'deleted_at', data_type: 'timestamp with time zone' },
              { column_name: 'name', data_type: 'text' },
              { column_name: 'sku', data_type: 'text' },
              { column_name: 'barcode', data_type: 'text' },
            ] as R[],
          }
        }
        if (q.includes('from "search_token_entity_types"')) {
          return { rows: [{ id: 42, name: variantEntity }] as R[] }
        }
        if (q.includes('from "search_token_fields"')) {
          return {
            rows: [
              { id: 10, name: 'name' },
              { id: 11, name: 'sku' },
              { id: 12, name: 'barcode' },
            ] as R[],
          }
        }
        if (q.includes('from "search_tokens"') && q.includes('limit')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('from "entity_indexes"') && q.includes('limit')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('count(*)')) {
          return { rows: [{ count: '0' }] as R[] }
        }
        return { rows: [] as R[] }
      },
      streamQuery(): AsyncIterableIterator<QueryResult<any>> {
        throw new Error('streamQuery unused')
      },
    }
    const driver: Driver = {
      async init() {},
      async acquireConnection() {
        return connection
      },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {},
      async destroy() {},
    }
    const capturingDb = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    try {
      const em = { getKysely: () => capturingDb } as unknown as EntityManager
      const encSvc = {
        getEncryptedFieldNames: async () => [],
        getEncryptedFieldNamesBatch: async () => new Map([[variantEntity, []]]),
        getDek: async () => ({ key: Buffer.alloc(32, 7).toString('base64'), fetchedAt: Date.now() }),
      }
      const engine = new HybridQueryEngine(em, {} as never, undefined, undefined, () => encSvc as any)
      await engine.query(variantEntity, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationIds: ['00000000-0000-4000-8000-000000000010'],
        fields: ['id', 'name', 'sku', 'barcode'],
        filters: {
          $or: [
            { name: { $ilike: '%alpha beta%' } },
            { sku: { $ilike: '%alpha beta%' } },
            { barcode: { $ilike: '%alpha beta%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      })

      const countSql = executedSql.find((q) => q.includes('count(*)') && q.includes('catalog_product_variants'))
      const selectSql = executedSql.find((q) => !q.includes('count(*)') && q.includes('catalog_product_variants') && q.includes('"b"."name"'))
      expect(countSql).toBeDefined()
      expect(selectSql).toBeDefined()

      for (const querySql of [countSql!, selectSql!]) {
        expect(querySql.match(/from "search_tokens"/g)).toHaveLength(1)
        expect(querySql).toContain('"b"."id" in (select "st_')
        expect(querySql).toContain('."field" = any($')
        expect(querySql).toContain('group by "st_')
        expect(querySql).toContain('normalize(("b"."name")::text, NFKD)')
        expect(querySql).toContain('normalize(("b"."sku")::text, NFKD)')
        expect(querySql).toContain('normalize(("b"."barcode")::text, NFKD)')
        // No per-branch IN (SELECT ...) inside the narrowing OR
        const narrowingStart = querySql.indexOf('normalize(("b"."name")::text, NFKD)')
        expect(querySql.slice(narrowingStart)).not.toContain('search_tokens')
      }
    } finally {
      setSearchTokenStorageModeForTests(null)
      invalidateAllSearchTokenSchemaCaches()
      if (prevKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
      else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = prevKey
    }
  })

  test('falls back to per-branch single-field $or compilation for a legacy provider without buildMultiFieldPositiveSubquery', async () => {
    const prevKey = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    invalidateAllSearchTokenSchemaCaches()
    setSearchTokenStorageModeForTests('compact_v2')

    const stockProvider = getActiveSearchTokenProvider()
    const singleFieldCalls: string[] = []
    const legacyProvider = {
      ...stockProvider,
      buildMultiFieldPositiveSubquery: undefined,
      buildPositiveSubquery: (eb: Parameters<typeof stockProvider.buildPositiveSubquery>[0], input: Parameters<typeof stockProvider.buildPositiveSubquery>[1]) => {
        singleFieldCalls.push(input.field)
        return stockProvider.buildPositiveSubquery(eb, input)
      },
    }
    registerDefaultSearchTokenProviderFactory(() => legacyProvider)

    const executedQueries: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const skuOnlyRow = {
      id: '00000000-0000-4000-8000-000000000777',
      name: 'Plain Jacket',
      sku: 'ALPHA-BETA-99',
      barcode: '000111222',
    }
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        const q = compiledQuery.sql
        executedQueries.push({ sql: q, parameters: compiledQuery.parameters })
        if (q.includes('"information_schema"."tables"')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('"information_schema"."columns"')) {
          return {
            rows: [
              { column_name: 'id', data_type: 'uuid' },
              { column_name: 'tenant_id', data_type: 'uuid' },
              { column_name: 'organization_id', data_type: 'uuid' },
              { column_name: 'deleted_at', data_type: 'timestamp with time zone' },
              { column_name: 'name', data_type: 'text' },
              { column_name: 'sku', data_type: 'text' },
              { column_name: 'barcode', data_type: 'text' },
            ] as R[],
          }
        }
        if (q.includes('from "search_token_entity_types"')) {
          return { rows: [{ id: 42, name: variantEntity }] as R[] }
        }
        if (q.includes('from "search_token_fields"')) {
          return {
            rows: [
              { id: 10, name: 'name' },
              { id: 11, name: 'sku' },
              { id: 12, name: 'barcode' },
            ] as R[],
          }
        }
        if (q.includes('count(*)')) {
          return { rows: [{ count: '1' }] as R[] }
        }
        if (q.includes('from "search_tokens"') && q.includes('limit') && !q.includes('"catalog_product_variants"')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('from "entity_indexes"') && q.includes('limit') && !q.includes('"catalog_product_variants"')) {
          return { rows: [{ one: 1 }] as R[] }
        }
        if (q.includes('"catalog_product_variants"')) {
          return { rows: [skuOnlyRow] as R[] }
        }
        return { rows: [] as R[] }
      },
      streamQuery(): AsyncIterableIterator<QueryResult<any>> {
        throw new Error('streamQuery unused')
      },
    }
    const driver: Driver = {
      async init() {},
      async acquireConnection() {
        return connection
      },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {},
      async destroy() {},
    }
    const capturingDb = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    try {
      // Direct guard check: hoisting declines when the active provider lacks buildMultiFieldPositiveSubquery
      const base = database.selectFrom('catalog_product_variants as b').select('b.id')
      expect(
        hybrid.tryApplyHoistedOrSearchTokens(
          base,
          [
            { base: [{ field: 'name', op: 'ilike', value: '%alpha beta%' }], cf: [] },
            { base: [{ field: 'sku', op: 'ilike', value: '%alpha beta%' }], cf: [] },
            { base: [{ field: 'barcode', op: 'ilike', value: '%alpha beta%' }], cf: [] },
          ],
          (name: string) => name,
          (col: string) => `b.${col}`,
          variantEntity,
          makeCompactRuntime(),
        ),
      ).toBeNull()

      const em = { getKysely: () => capturingDb } as unknown as EntityManager
      const encSvc = {
        getEncryptedFieldNames: async () => [],
        getEncryptedFieldNamesBatch: async () => new Map([[variantEntity, []]]),
        getDek: async () => ({ key: Buffer.alloc(32, 7).toString('base64'), fetchedAt: Date.now() }),
      }
      const engine = new HybridQueryEngine(em, {} as never, undefined, undefined, () => encSvc as any)
      const result = await engine.query<{ id: string; sku: string }>(variantEntity, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationIds: ['00000000-0000-4000-8000-000000000010'],
        fields: ['id', 'name', 'sku', 'barcode'],
        filters: {
          $or: [
            { name: { $ilike: '%alpha beta%' } },
            { sku: { $ilike: '%alpha beta%' } },
            { barcode: { $ilike: '%alpha beta%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      })

      expect(result.total).toBe(1)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.id).toBe(skuOnlyRow.id)
      // Every OR branch was compiled individually via single-field buildPositiveSubquery
      expect(singleFieldCalls).toEqual(expect.arrayContaining(['name', 'sku', 'barcode']))

      const countQuery = executedQueries.find((entry) => entry.sql.includes('count(*)') && entry.sql.includes('catalog_product_variants'))
      const selectQuery = executedQueries.find((entry) => !entry.sql.includes('count(*)') && entry.sql.includes('catalog_product_variants') && entry.sql.includes('"b"."name"'))
      expect(countQuery).toBeDefined()
      expect(selectQuery).toBeDefined()

      for (const queryEntry of [countQuery!, selectQuery!]) {
        expect(queryEntry.sql.match(/from "search_tokens"/g)).toHaveLength(3)
        expect(queryEntry.sql).not.toContain('::int[])')
        expect(queryEntry.parameters).toEqual(expect.arrayContaining([10, 11, 12]))
      }
    } finally {
      resetSearchTokenProviderRegistryForTests()
      setSearchTokenStorageModeForTests(null)
      invalidateAllSearchTokenSchemaCaches()
      if (prevKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
      else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = prevKey
    }
  })
})
