/**
 * Regression unit coverage for #11862: every search-token filter path in
 * HybridQueryEngine must compile to an uncorrelated `<recordIdColumn>::text in
 * (select <alias>.entity_id ...)` subquery with index-friendly `tenant_id`
 * predicates (`=` / `is null`), never a per-row correlated `EXISTS`.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { hashToken } from '@open-mercato/shared/lib/search/tokenize'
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
