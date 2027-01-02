import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql, type RawBuilder } from 'kysely'
import { BasicQueryEngine } from '../engine'
import { normalizeFilters } from '../join-utils'
import {
  buildNotIlikePredicate,
  ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
  EncryptedNegationUnsupportedError,
  prepareNotIlikeFilters,
  type NegatedTextContext,
} from '../not-ilike'
import { resolveSearchConfig } from '../../search/config'
import { hashToken, tokenizeStrictQuery } from '../../search/tokenize'
import { hashSearchTokenCandidates, type SearchTokenKeyMaterial } from '../../search/tokenKey'

const database = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })
const base = () => database.selectFrom('customers as base').select('base.id')
type Builder = ReturnType<typeof base>
type Internals = {
  buildCfValueExistsExpression: (eb: unknown, options: {
    source: { entityId: string; alias: string; table: string; recordIdExpr: RawBuilder<string> }
    qualify: (column: string) => string; tenantId: string; key: string; op: 'overlap' | 'not_ilike'; value: unknown
  }) => RawBuilder<boolean>
  applyColumnOp: (builder: Builder, column: string, op: string, value: unknown) => Builder
  buildColumnOpExpression: (eb: unknown, column: string, op: string, value: unknown) => RawBuilder<boolean>
  buildIndexDocOpExpression: (eb: unknown, options: {
    entity: string; field: string; op: 'not_ilike'; value: unknown; recordIdColumn: string; tenantId: string; withDeleted: boolean
  }) => RawBuilder<boolean>
}
const engine = new BasicQueryEngine({} as EntityManager, () => database) as unknown as Internals
const config = { ...resolveSearchConfig(), minTokenLength: 3, enablePartials: false }

async function valueFor(pattern: string, encryptedFields: string[] | null, searchEnabled = true, fieldName = 'display_name'): Promise<unknown> {
  const filters = normalizeFilters({ [fieldName]: { $not: { $ilike: pattern } } })
  await prepareNotIlikeFilters(filters, async (field) => ({
    field, entity: 'customers:customer_entity', recordIdColumn: 'base.id', organizationIdColumn: 'base.organization_id', tenantId: 'tenant-1',
    organizationScope: { ids: ['org-1'], includeNull: true }, searchEnabled, searchConfig: config, encryptedFields,
  }))
  return filters[0].value
}

describe('BasicQueryEngine text negation', () => {
  test('binds the plaintext single-character pattern on direct, OR and document paths', async () => {
    const value = await valueFor('%x%', [])
    const direct = engine.applyColumnOp(base(), 'base.display_name', 'not_ilike', value).compile()
    const grouped = base().where((eb) => engine.buildColumnOpExpression(eb, 'base.display_name', 'not_ilike', value)).compile()
    const doc = base().where((eb) => engine.buildIndexDocOpExpression(eb, {
      entity: 'customers:customer_entity', field: 'display_name', op: 'not_ilike', value,
      recordIdColumn: 'base.id', tenantId: 'tenant-1', withDeleted: false,
    })).compile()
    expect(direct.sql).toContain('"base"."display_name" not ilike $2')
    expect(grouped.sql).toEqual(direct.sql)
    expect(doc.sql).toContain('not ilike')
    expect(direct.parameters.at(-1)).toBe('%x%')
    expect(doc.parameters).toContain('%x%')
    expect(direct.sql).not.toContain('coalesce')
  })

  test('never inlines hostile pattern text', async () => {
    const pattern = "%'); drop table customers; --%"
    const value = await valueFor(pattern, [])
    const compiled = engine.applyColumnOp(base(), 'base.display_name', 'not_ilike', value).compile()
    expect(compiled.sql).not.toContain('drop table')
    expect(compiled.parameters.at(-1)).toBe(pattern)
  })

  test('encrypted negation requires scoped field-token presence and negates all matching hashes', async () => {
    const value = await valueFor('%Daniel Harris%', ['displayName'])
    const compiled = engine.applyColumnOp(base(), 'base.display_name', 'not_ilike', value).compile()
    const grouped = base().where((eb) => engine.buildColumnOpExpression(eb, 'base.display_name', 'not_ilike', value)).compile()
    expect(grouped.sql).toBe(compiled.sql)
    expect(compiled.sql).toContain('"base"."display_name" is not null')
    expect(compiled.sql).toContain('"base"."id" is not null')
    expect(compiled.sql).toMatch(/and exists \(select 1 from search_tokens/)
    expect(compiled.sql).toMatch(/and not \(\("base"\."id"::text \|\| '\|' \|\| coalesce\("base"\."organization_id"::text, ''\)\) in \(/)
    expect(compiled.sql.match(/organization_id is not distinct from "base"\."organization_id"/g)).toHaveLength(1)
    expect(compiled.sql).toContain('entity_id is not null')
    expect(compiled.sql).toContain('group by entity_id, organization_id')
    expect(compiled.sql).toContain('having count(distinct token_hash) >=')
    expect(compiled.sql).not.toContain('not ilike')
    expect(compiled.parameters).toEqual(expect.arrayContaining([
      'customers:customer_entity', 'display_name', 'tenant-1', 'org-1', 2,
      ...tokenizeStrictQuery('%Daniel Harris%', config).hashes,
    ]))
    expect(compiled.parameters.filter((parameter) => parameter === 'tenant-1')).toHaveLength(2)
    expect(compiled.parameters.filter((parameter) => parameter === 'display_name')).toHaveLength(2)
    expect(compiled.parameters.filter((parameter) => parameter === 'org-1')).toHaveLength(2)
    expect(compiled.sql).toContain('or organization_id is null')
  })

  test.each(['%x%', '%_%', '%!%'])('rejects an unindexable encrypted pattern %s explicitly', async (pattern) => {
    await expect(valueFor(pattern, ['display_name'])).rejects.toThrow(TypeError)
    await expect(valueFor(pattern, ['display_name'])).rejects.toBeInstanceOf(TypeError)
  })

  test('rejects unavailable encrypted token search instead of comparing ciphertext', async () => {
    await expect(valueFor('%Daniel%', ['display_name'], false)).rejects.toThrow(TypeError)
    await expect(valueFor('%Daniel%', ['display_name'], false)).rejects.toBeInstanceOf(EncryptedNegationUnsupportedError)
    await expect(valueFor('%Daniel%', ['display_name'], false)).rejects.toMatchObject({
      code: ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
      reason: 'search_disabled',
    })
    await expect(valueFor('%x%', null)).rejects.toThrow(TypeError)
    await expect(valueFor('%x%', null)).rejects.toMatchObject({
      code: ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
      reason: 'unindexable_term',
    })
  })

  test('encrypted negation uses tokenizeStrictQuery: single hash for Lina and partial-aware deduplication for lin lina', async () => {
    const partialCfg = { ...resolveSearchConfig(), minTokenLength: 3, enablePartials: true }
    const exactCfg = { ...resolveSearchConfig(), minTokenLength: 3, enablePartials: false }
    const compileWith = async (pattern: string, searchConfig: typeof partialCfg) => {
      const filters = normalizeFilters({ display_name: { $not: { $ilike: pattern } } })
      await prepareNotIlikeFilters(filters, async (field) => ({
        field,
        entity: 'customers:customer_entity',
        recordIdColumn: 'base.id',
        organizationIdColumn: 'base.organization_id',
        tenantId: 'tenant-1',
        organizationScope: { ids: ['org-1'], includeNull: true },
        searchEnabled: true,
        searchConfig,
        encryptedFields: ['displayName'],
      }))
      return engine.applyColumnOp(base(), 'base.display_name', 'not_ilike', filters[0].value).compile()
    }

    const linaHash = hashToken('lina', partialCfg)
    const linHash = hashToken('lin', partialCfg)

    const linaCompiled = await compileWith('%Lina%', partialCfg)
    expect(linaCompiled.parameters).toContain(linaHash)
    expect(linaCompiled.parameters).not.toContain(linHash)
    expect(linaCompiled.parameters.at(-1)).toBe(1)

    const linLinaPartial = await compileWith('%lin lina%', partialCfg)
    expect(linLinaPartial.parameters).toContain(linaHash)
    expect(linLinaPartial.parameters).not.toContain(linHash)
    expect(linLinaPartial.parameters.at(-1)).toBe(1)

    const linLinaExact = await compileWith('%lin lina%', exactCfg)
    expect(linLinaExact.parameters).toContain(hashToken('lin', exactCfg))
    expect(linLinaExact.parameters).toContain(hashToken('lina', exactCfg))
    expect(linLinaExact.parameters.at(-1)).toBe(2)
  })

  test('plain SQL negation retains SQL-null exclusion', () => {
    const compiled = base().where(buildNotIlikePredicate('base.display_name', '%x%')).compile()
    expect(compiled.sql).toContain('"base"."display_name" not ilike $2')
    expect(compiled.sql).not.toMatch(/is null|coalesce/)
    expect(compiled.sql).toContain('then false else')
    expect(compiled.parameters[0]).toContain(':v1')
    expect(compiled.parameters[0]).toContain(':v2')
  })
})


test('all-tags custom-field predicates use independent value rows', () => {
  const source = { entityId: 'customers:customer_entity', alias: 'base', table: 'customers', recordIdExpr: sql<string>`${sql.ref('base.id')}::text` }
  const compiled = base().where((eb) => eb.and(['alpha', 'beta'].map((tag) => engine.buildCfValueExistsExpression(eb, {
    source, qualify: (column) => `base.${column}`, tenantId: 'tenant-1', key: 'tags', op: 'overlap', value: [tag],
  })))).compile()
  expect(compiled.sql.match(/exists \(select/g)).toHaveLength(2)
  expect(compiled.sql).toMatch(/"cfev_\d+"\."value_text"/)
  expect(compiled.parameters).toEqual(expect.arrayContaining(['alpha', 'beta', 'tenant-1', 'tags']))
})


test('custom-field plaintext remains literal while ciphertext uses scoped tokens', async () => {
  const value = await valueFor('%Daniel%', [], true, 'cf:secret')
  const compiled = engine.applyColumnOp(base(), 'base.value_text', 'not_ilike', value).compile()
  expect(compiled.sql).toContain('then')
  expect(compiled.sql).toMatch(/and not \(\("base"\."id"::text \|\| '\|' \|\| coalesce\("base"\."organization_id"::text, ''\)\) in \(/)
  expect(compiled.sql).toContain('else "base"."value_text" not ilike')
  expect(compiled.parameters).toContain('cf:secret')
  const short = await valueFor('%x%', [], false, 'cf:secret')
  const shortQuery = engine.applyColumnOp(base(), 'base.value_text', 'not_ilike', short).compile()
  expect(shortQuery.sql).toContain('then false')
  expect(shortQuery.parameters).toContain('%x%')
})

test('custom-field negation checks every value row and requires a present value', async () => {
  const value = await valueFor('%Daniel%', [], true, 'cf:secret')
  const source = { entityId: 'customers:customer_entity', alias: 'base', table: 'customers', recordIdExpr: sql<string>`${sql.ref('base.id')}::text` }
  const compiled = base().where((expression) => engine.buildCfValueExistsExpression(expression, {
    source, qualify: (column) => `base.${column}`, tenantId: 'tenant-1', key: 'secret', op: 'not_ilike', value,
  })).compile()
  expect(compiled.sql).toMatch(/exists \(select[\s\S]*coalesce\(CASE[\s\S]*value_text[\s\S]*is not null/)
  expect(compiled.sql).toContain('and not exists (')
  expect(compiled.sql).toContain('not case when')
  expect(compiled.sql).toContain('and not exists (')
})

test('single-org encrypted negation uses uncorrelated entity_id IN subquery without composite key', async () => {
  const filters = normalizeFilters({ display_name: { $not: { $ilike: '%Daniel%' } } })
  await prepareNotIlikeFilters(filters, async (field) => ({
    field, entity: 'customers:customer_entity', recordIdColumn: 'base.id', organizationIdColumn: 'base.organization_id', tenantId: 'tenant-1',
    organizationScope: { ids: ['org-1'], includeNull: false }, searchEnabled: true, searchConfig: config, encryptedFields: ['displayName'],
  }))
  const compiled = engine.applyColumnOp(base(), 'base.display_name', 'not_ilike', filters[0].value).compile()
  expect(compiled.sql).toContain('"base"."id" is not null')
  expect(compiled.sql).toMatch(/and not \("base"\."id"::text in \(/)
  expect(compiled.sql).toContain('select entity_id from search_tokens')
  expect(compiled.sql).toContain('group by entity_id')
  expect(compiled.sql).not.toContain("|| '|'")
})

describe('compact_v2 negated text SQL compilation (#11831 / #11952)', () => {
  const keyV1: SearchTokenKeyMaterial = {
    key: Buffer.alloc(32, 0x11),
    keyVersion: 1,
    scope: 'tenant',
  }
  const keyV2: SearchTokenKeyMaterial = {
    key: Buffer.alloc(32, 0x22),
    keyVersion: 2,
    scope: 'tenant',
  }
  const entityTypeIds = new Map([['customers:customer_entity', 7]])
  const fieldIds = new Map([['display_name', 12], ['cf:notes', 19]])

  async function compileCompact(
    pattern: string,
    overrides: Partial<NegatedTextContext> = {},
    fieldName = 'display_name',
  ) {
    const filters = normalizeFilters({ [fieldName]: { $not: { $ilike: pattern } } })
    await prepareNotIlikeFilters(filters, async (field) => ({
      field,
      entity: 'customers:customer_entity',
      recordIdColumn: 'base.id',
      recordIdIsUuid: true,
      organizationIdColumn: 'base.organization_id',
      tenantId: 'tenant-1',
      organizationScope: { ids: ['org-1'], includeNull: false },
      searchEnabled: true,
      searchConfig: config,
      encryptedFields: ['displayName'],
      storageMode: 'compact_v2',
      entityTypeIds,
      fieldIds,
      readKeys: [keyV1],
      ...overrides,
    }))
    return engine.applyColumnOp(base(), `base.${fieldName.replace(/^cf:/, '')}`, 'not_ilike', filters[0].value).compile()
  }

  test('single-org UUID fast path omits ::text cast, composite key, and GROUP BY for single word', async () => {
    const compiled = await compileCompact('%Daniel%')
    expect(compiled.sql).toContain('"base"."id" is not null')
    expect(compiled.sql).toMatch(/and not \("base"\."id" in \(\s*select entity_id from search_tokens/)
    expect(compiled.sql).toContain('entity_id is not null')
    expect(compiled.sql).toContain('token_hash = any(')
    expect(compiled.sql).toContain('::bigint[]')
    expect(compiled.sql).not.toContain('"base"."id"::text')
    expect(compiled.sql).not.toContain("|| '|'")
    expect(compiled.sql).not.toContain('group by')
    expect(compiled.parameters).toEqual(expect.arrayContaining([7, 12, 'tenant-1', 'org-1']))
  })

  test('single-org non-UUID path uses regex-guarded UUID cast in EXISTS and casts recordId/entity_id to text in NOT IN', async () => {
    const compiled = await compileCompact('%Daniel%', { recordIdIsUuid: false })
    expect(compiled.sql).toMatch(
      /entity_id = \(case when "base"\."id"::text ~ \$\d+ then "base"\."id"::text::uuid else null::uuid end\)/,
    )
    expect(compiled.sql).not.toContain('entity_id::text = "base"."id"::text')
    expect(compiled.parameters).toContain('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
    expect(compiled.sql).toMatch(/and not \(lower\("base"\."id"::text\) in \(\s*select entity_id::text from search_tokens/)
    expect(compiled.sql).not.toContain("|| '|'")
  })

  test('multi-org and null-org scope uses composite key and GROUP BY entity_id, organization_id', async () => {
    const compiled = await compileCompact('%Daniel Harris%', {
      organizationScope: { ids: ['org-1', 'org-2'], includeNull: true },
    })
    expect(compiled.sql).toMatch(/and not \(\(lower\("base"\."id"::text\) \|\| '\|' \|\| coalesce\("base"\."organization_id"::text, ''\)\) in \(\s*select entity_id::text \|\| '\|' \|\| coalesce\(organization_id::text, ''\) from search_tokens/)
    expect(compiled.sql).toContain('group by entity_id, organization_id')
    expect(compiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case when token_hash = ')
    expect(compiled.sql).toContain('::bit(64)), 0) >=')
    expect(compiled.parameters).toEqual(expect.arrayContaining([2, 'org-1', 'org-2']))
  })

  test('organizationIdColumn: null restricts to organization_id is null without composite key', async () => {
    const compiled = await compileCompact('%Daniel%', {
      organizationIdColumn: null,
      organizationScope: null,
    })
    expect(compiled.sql).toContain('and organization_id is null')
    expect(compiled.sql).toMatch(/and not \("base"\."id" in \(\s*select entity_id from search_tokens/)
    expect(compiled.sql).not.toContain("|| '|'")
  })

  test('multi-word multi-key rotation emits CASE word-slot HAVING predicate', async () => {
    const compiled = await compileCompact('%Daniel Harris%', {
      readKeys: [keyV1, keyV2],
    })
    expect(compiled.sql).toContain('group by entity_id')
    expect(compiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case when token_hash = any(')
    expect(compiled.sql).toContain('then $')
    expect(compiled.sql).toContain('::bit(64)), 0) >=')
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(['daniel', 'harris'], [keyV1, keyV2])
    expect(allHashes).toHaveLength(4)
    expect(hashesByWord).toHaveLength(2)
    expect(compiled.parameters).toContainEqual(allHashes)
  })

  test('aggregate search_text field omits field = predicate in compact_v2', async () => {
    const compiled = await compileCompact('%Daniel%', { field: 'search_text', encryptedFields: ['search_text'] }, 'search_text')
    expect(compiled.sql).toContain('entity_type = $')
    expect(compiled.sql).not.toContain('and field =')
  })

  test.each([
    ['missing entityTypeId', { entityTypeIds: new Map<string, number>() }],
    ['missing fieldId', { fieldIds: new Map<string, number>() }],
    ['missing readKeys', { readKeys: [] }],
  ])('fails closed to false when %s', async (_label, overrides) => {
    const compiled = await compileCompact('%Daniel%', overrides)
    expect(compiled.sql).toMatch(/where false\b/)
  })

  test('isLongTextField preserves whole-word tokens without prefix pruning', async () => {
    const partialCfg = { ...resolveSearchConfig(), minTokenLength: 3, enablePartials: true }
    const longCompiled = await compileCompact('%anna annabelle%', {
      searchConfig: partialCfg,
      isLongTextField: true,
    }, 'cf:notes')
    const shortCompiled = await compileCompact('%anna annabelle%', {
      searchConfig: partialCfg,
      isLongTextField: false,
    }, 'cf:notes')
    const bothHashes = hashSearchTokenCandidates(['anna', 'annabelle'], [keyV1]).allHashes
    const prunedHashes = hashSearchTokenCandidates(['annabelle'], [keyV1]).allHashes
    expect(longCompiled.parameters).toContainEqual(bothHashes)
    expect(longCompiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case when token_hash = ')
    expect(shortCompiled.parameters).toContainEqual(prunedHashes)
    expect(shortCompiled.sql).not.toContain('having ')
  })

  test('#11995: 2-domain dual-read keys emit CASE word-slot HAVING predicate for multi-word not_ilike', async () => {
    const plainKey: SearchTokenKeyMaterial = {
      key: Buffer.alloc(32, 0x31),
      keyVersion: 7,
      scope: 'tenant',
      domain: 'plaintext',
    }
    const encKey: SearchTokenKeyMaterial = {
      key: Buffer.alloc(32, 0x32),
      keyVersion: 7,
      scope: 'tenant',
      domain: 'encrypted',
    }
    const compiled = await compileCompact('%Daniel Harris%', {
      readKeys: [plainKey, encKey],
    })
    expect(compiled.sql).toContain('group by entity_id')
    expect(compiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case when token_hash = any(')
    expect(compiled.sql).toContain('::bit(64)), 0) >=')
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(['daniel', 'harris'], [plainKey, encKey])
    expect(allHashes).toHaveLength(4)
    expect(hashesByWord).toHaveLength(2)
    expect(compiled.parameters).toContainEqual(allHashes)
  })
})
