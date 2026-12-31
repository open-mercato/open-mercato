import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import {
  createPostgresSearchTokenProvider,
  type SearchTokenHostCallbacks,
  type SearchTokenKeyMaterial,
  type SearchTokenReadContext,
} from '../index'
import {
  buildCompactMultiWordHavingSql,
  buildCompactWordSlotCaseSql,
} from '../read'
import { MAX_BITMASK_WORD_SLOTS } from '../bitmask'

function createCompileDb() {
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function createCapturingDb(
  responder: (sqlText: string, parameters: readonly unknown[]) => Array<Record<string, unknown>>,
) {
  const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiled: CompiledQuery) => {
            executed.push({ sql: compiled.sql, parameters: compiled.parameters })
            return { rows: responder(compiled.sql, compiled.parameters) as R[] }
          },
          streamQuery: async function* () {
            // unused
          },
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, executed }
}

function makeTokens(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `tok${String(idx).padStart(2, '0')}`)
}

function createMockHost(): SearchTokenHostCallbacks {
  return {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    reportError: jest.fn(),
    resolveReadKeys: jest.fn(async () => []),
    resolveWriteKeySet: jest.fn(async () => {
      throw new Error('unused')
    }),
    hashSearchToken: jest.fn((token, km) => ({ hash: `${km.keyVersion}00${token.length}`, keyVersion: km.keyVersion })),
    hashSearchTokenCandidates: jest.fn((tokens, keys) => {
      const hashesByWord = tokens.map((token, wi) => keys.map((k) => `${k.keyVersion}0${wi}${token.length}`))
      const allHashes = Array.from(new Set(hashesByWord.flat()))
      return { allHashes, hashesByWord }
    }),
    hashLegacyToken: jest.fn((token) => `legacy_${token}`),
  }
}

describe('PostgresSearchTokenProvider read & predicate builders', () => {
  const db = createCompileDb()
  const key1: SearchTokenKeyMaterial = { key: Buffer.alloc(32, 1), keyVersion: 1, scope: 'tenant', domain: 'plaintext' }
  const key2: SearchTokenKeyMaterial = { key: Buffer.alloc(32, 2), keyVersion: 2, scope: 'tenant', domain: 'encrypted' }

  it('passes a single-source token select to the scoped ID reader with its original tenant and organization', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('legacy_v1')
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const organizationId = '00000000-0000-4000-8000-000000000010'
    const searchedId = '00000000-0000-4000-8000-000000000100'
    const lookup = await provider.findEntityIdsAcrossSources(db, {
      sources: [{ entityType: 'customers:customer_deal', fields: ['title'] }],
      tokens: ['offer'],
      legacyHashes: ['legacy_offer'],
      scope: { tenantId, organizationIds: [organizationId] },
      maxCrossTenantScopes: 500,
      readScopedIds: async (executor, statement, column) => {
        expect(executor).toBe(db)
        expect(column).toBe('entity_id')
        const compiled = sql`${statement}`.compile(db)
        expect(compiled.sql).toContain('"tenant_id" =')
        expect(compiled.sql).toContain('"organization_id" in')
        expect(compiled.parameters).toEqual(expect.arrayContaining([tenantId, organizationId, 'title', 'legacy_offer']))
        return [searchedId]
      },
    })
    expect(lookup).toEqual({ matched: true, ids: [searchedId] })
  })

  it('builds compact_v2 positive subquery with native uuid comparison and distinct fast-path for 1 word', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    const readContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['customers:customer_entity', 7]]),
      fieldIds: new Map([['display_name', 12]]),
      readKeys: [key1],
    }

    const compiled = db
      .selectFrom('customer_entities as base')
      .select('base.id')
      .where((eb) =>
        provider.buildPositivePredicate(eb, {
          alias: 'st_0',
          entity: 'customers:customer_entity',
          field: 'display_name',
          tokens: ['acme'],
          legacyHashes: ['legacy_acme'],
          recordIdColumn: 'base.id',
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext,
        }),
      )
      .compile()

    expect(compiled.sql).toContain('"base"."id" in (select distinct "st_0"."entity_id" from "search_tokens" as "st_0"')
    expect(compiled.sql).toContain('::bigint[]')
    expect(compiled.sql).not.toContain('::text in')
  })

  it('builds multi-key word_slot CASE HAVING on compact_v2 multi-word queries', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    const readContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['customers:customer_entity', 7]]),
      fieldIds: new Map([['display_name', 12]]),
      readKeys: [key1, key2],
    }

    const compiled = db
      .selectFrom('customer_entities as base')
      .select('base.id')
      .where((eb) =>
        provider.buildPositivePredicate(eb, {
          alias: 'st_1',
          entity: 'customers:customer_entity',
          field: 'display_name',
          tokens: ['acme', 'corp'],
          legacyHashes: ['legacy_acme', 'legacy_corp'],
          recordIdColumn: 'base.id',
          recordIdIsUuid: false,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext,
        }),
      )
      .compile()

    expect(compiled.sql).toContain('"base"."id"::text in (select "st_1"."entity_id"::text as "entity_id"')
    expect(compiled.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case when')
    expect(compiled.sql).toContain('::bit(64)), 0) >=')
    expect(compiled.sql).not.toContain('count(distinct')
  })

  it('fails closed to false when entityTypeId is missing in compact_v2', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    const readContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map(),
      fieldIds: new Map(),
      readKeys: [key1],
    }
    const compiled = db
      .selectFrom('customer_entities as base')
      .select('base.id')
      .where((eb) =>
        provider.buildPositivePredicate(eb, {
          alias: 'st_2',
          entity: 'customers:missing',
          field: 'display_name',
          tokens: ['acme'],
          legacyHashes: ['legacy_acme'],
          recordIdColumn: 'base.id',
          applyOrganizationScope: (q) => q,
          readContext,
        }),
      )
      .compile()
    expect(compiled.sql).toContain('where false')
  })

  it('builds uncorrelated compact_v2 exclusion predicate without ExpressionBuilder', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    const readContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['customers:customer_entity', 7]]),
      fieldIds: new Map([['display_name', 12]]),
      readKeys: [key1, key2],
    }
    const predicate = provider.buildExclusionPredicate({
      expression: sql.ref('base.display_name'),
      entity: 'customers:customer_entity',
      field: 'display_name',
      tokens: ['acme', 'corp'],
      legacyHashes: ['legacy_acme', 'legacy_corp'],
      recordIdColumn: 'base.id',
      recordIdIsUuid: true,
      organizationIdColumn: 'base.organization_id',
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationScope: { ids: ['00000000-0000-4000-8000-000000000010'], includeNull: false },
      readContext,
    })
    const compiled = db.selectFrom('customer_entities as base').select('base.id').where(predicate).compile()
    expect(compiled.sql).toContain('exists (select 1 from search_tokens where')
    expect(compiled.sql).toContain('not ("base"."id" in (')
    expect(compiled.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case when')
    expect(compiled.sql).toContain('::bit(64)), 0) >=')
    expect(compiled.sql).not.toContain('count(distinct')
  })

  it('stops cross-tenant key resolution workers after first error instead of draining remaining tenants', async () => {
    const tenantIds = Array.from(
      { length: 40 },
      (_, idx) => `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    )
    const host = createMockHost()
    const resolveReadKeys = jest.fn(async ({ tenantId }: { tenantId: string | null }) => {
      if (tenantId === tenantIds[0]) {
        throw new Error('KMS unavailable for tenant 0')
      }
      // Simulate warm-cache / healthy tenants resolving after a microtask tick
      await Promise.resolve()
      return [key1]
    })
    host.resolveReadKeys = resolveReadKeys

    const provider = createPostgresSearchTokenProvider(host)
    provider.setStorageModeForTests('compact_v2')

    const mockDb = {
      selectFrom: (table: string) => ({
        select: () => ({
          where: () => ({
            execute: async () => (
              table === 'search_token_entity_types'
                ? [{ id: 7, name: 'customers:customer_entity' }]
                : [{ id: 12, name: 'display_name' }]
            ),
          }),
        }),
      }),
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: String(node), parameters: [], query: node }),
        executeQuery: async () => ({
          rows: tenantIds.map((tenant_id) => ({ tenant_id })),
        }),
        withPlugins: () => ({}),
      }),
    } as any

    await expect(
      provider.findEntityIds(mockDb, {
        entityType: 'customers:customer_entity',
        tokens: ['acme'],
        legacyHashes: ['legacy_acme'],
        fields: ['display_name'],
        scope: {},
        maxCrossTenantScopes: 500,
      }),
    ).rejects.toThrow('KMS unavailable for tenant 0')

    // Allow any background worker loops to settle if they failed to observe the stop flag
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(resolveReadKeys.mock.calls.length).toBeLessThanOrEqual(16)
  })

  it('fails closed on empty legacyHashes in buildPositiveSubquery and findEntityIds under legacy storage mode', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('legacy_v1')

    let builtKind: string | undefined
    const compiled = db
      .selectFrom('customer_entities as base')
      .select('base.id')
      .where((eb) => {
        const sub = provider.buildPositiveSubquery(eb, {
          alias: 'st_legacy_empty',
          entity: 'customers:customer_entity',
          field: 'display_name',
          tokens: ['acme'],
          legacyHashes: [],
          recordIdColumn: 'base.id',
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext: null,
        })
        builtKind = sub.kind
        return sub.kind === 'never' ? sql<boolean>`false` : sql<boolean>`true`
      })
      .compile()

    expect(builtKind).toBe('never')
    expect(compiled.sql).toContain('where false')

    const failOnQueryDb = {
      selectFrom: () => {
        throw new Error('must not query legacy search_tokens with empty legacyHashes')
      },
    } as any

    const lookup = await provider.findEntityIds(failOnQueryDb, {
      entityType: 'customers:customer_entity',
      tokens: ['acme'],
      legacyHashes: [],
      fields: ['display_name'],
      scope: { tenantId: '00000000-0000-4000-8000-000000000001' },
    })

    expect(lookup).toEqual({ matched: true, ids: [] })

    const exclusionPredicate = provider.buildExclusionPredicate({
      expression: sql.ref('base.display_name'),
      entity: 'customers:customer_entity',
      field: 'display_name',
      tokens: ['acme'],
      legacyHashes: [],
      recordIdColumn: 'base.id',
      recordIdIsUuid: true,
      organizationIdColumn: 'base.organization_id',
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationScope: { ids: ['00000000-0000-4000-8000-000000000010'], includeNull: false },
      readContext: null,
    })
    const exclusionCompiled = db
      .selectFrom('customer_entities as base')
      .select('base.id')
      .where(exclusionPredicate)
      .compile()
    expect(exclusionCompiled.sql).toContain('where false')
    expect(exclusionCompiled.sql).not.toContain('token_hash in ()')

    const crossSourceFailDb = {
      ...failOnQueryDb,
      getExecutor: () => {
        throw new Error('must not execute UNION ALL query with empty legacyHashes')
      },
    } as any
    const crossSourceLookup = await provider.findEntityIdsAcrossSources(crossSourceFailDb, {
      sources: [
        { entityType: 'customers:customer_entity', fields: ['display_name'] },
        { entityType: 'customers:customer_person_profile', fields: ['first_name'] },
      ],
      tokens: ['acme'],
      legacyHashes: [],
      scope: { tenantId: '00000000-0000-4000-8000-000000000001' },
      maxCrossTenantScopes: 500,
    })
    expect(crossSourceLookup).toEqual({ matched: true, ids: [] })
  })

  it('builds compact_v2 multi-field positive subquery for single-word and multi-word queries', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    expect(typeof provider.buildMultiFieldPositiveSubquery).toBe('function')
    const readContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['catalog:catalog_product_variant', 19]]),
      fieldIds: new Map([
        ['name', 101],
        ['sku', 102],
        ['barcode', 103],
      ]),
      readKeys: [key1],
    }

    const singleWord = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const built = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_mf_1',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['jacket'],
          legacyHashes: ['legacy_jacket'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext,
        })
        return built.kind === 'subquery' ? sql<boolean>`${sql.ref('b.id')} in ${built.subquery}` : sql<boolean>`false`
      })
      .compile()

    expect(singleWord.sql).toContain('"b"."id" in (select distinct "st_mf_1"."entity_id" from "search_tokens" as "st_mf_1"')
    expect(singleWord.sql).toContain('"st_mf_1"."field" = any($')
    expect(singleWord.sql).toContain('::int[])')
    expect(singleWord.sql).not.toContain('group by')
    expect(singleWord.parameters).toContainEqual([101, 102, 103])

    const multiWord = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const built = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_mf_2',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['alpha', 'beta'],
          legacyHashes: ['legacy_alpha', 'legacy_beta'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext,
        })
        return built.kind === 'subquery' ? sql<boolean>`${sql.ref('b.id')} in ${built.subquery}` : sql<boolean>`false`
      })
      .compile()

    expect(multiWord.sql).toContain('"b"."id" in (select "st_mf_2"."entity_id" from "search_tokens" as "st_mf_2"')
    expect(multiWord.sql).toContain('"st_mf_2"."field" = any($')
    expect(multiWord.sql).toContain('::int[])')
    expect(multiWord.sql).toContain('group by "st_mf_2"."entity_id", "st_mf_2"."field"')
    expect(multiWord.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case when')
    expect(multiWord.sql).toContain('::bit(64)), 0) >=')
    expect(multiWord.sql).not.toContain('count(distinct')
    expect(multiWord.parameters).toContainEqual([101, 102, 103])

    // Empty fields list fails closed to never
    let emptyKind: string | undefined
    db.selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const built = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_mf_empty',
          entity: 'catalog:catalog_product_variant',
          fields: [],
          tokens: ['jacket'],
          legacyHashes: ['legacy_jacket'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext,
        })
        emptyKind = built.kind
        return sql<boolean>`false`
      })
      .compile()
    expect(emptyKind).toBe('never')
  })

  it('handles partial and zero fieldIds resolution for compact_v2 multi-field queries', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())

    // 2 of 3 fields resolved (barcode missing from dictionary)
    const partialTwoContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['catalog:catalog_product_variant', 19]]),
      fieldIds: new Map([
        ['name', 101],
        ['sku', 102],
      ]),
      readKeys: [key1],
    }
    let partialTwoKind: string | undefined
    const partialTwo = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const sub = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_partial_2',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['alpha', 'beta'],
          legacyHashes: ['legacy_alpha', 'legacy_beta'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext: partialTwoContext,
        })
        partialTwoKind = sub.kind
        return sub.kind === 'subquery' ? sql<boolean>`${sql.ref('b.id')} in ${sub.subquery}` : sql<boolean>`false`
      })
      .compile()

    expect(partialTwoKind).toBe('subquery')
    expect(partialTwo.sql).toContain('"st_partial_2"."field" = any($')
    expect(partialTwo.sql).toContain('group by "st_partial_2"."entity_id", "st_partial_2"."field"')
    expect(partialTwo.parameters).toContainEqual([101, 102])

    // 1 of 3 fields resolved -> uses scalar field = id and group by entity_id
    const partialOneContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['catalog:catalog_product_variant', 19]]),
      fieldIds: new Map([['name', 101]]),
      readKeys: [key1],
    }
    const partialOne = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const built = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_partial_1',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['alpha', 'beta'],
          legacyHashes: ['legacy_alpha', 'legacy_beta'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext: partialOneContext,
        })
        return built.kind === 'subquery' ? sql<boolean>`${sql.ref('b.id')} in ${built.subquery}` : sql<boolean>`false`
      })
      .compile()

    expect(partialOne.sql).toContain('"st_partial_1"."field" = $')
    expect(partialOne.sql).not.toContain('::int[])')
    expect(partialOne.sql).toContain('group by "st_partial_1"."entity_id"')
    expect(partialOne.sql).not.toContain('group by "st_partial_1"."entity_id", "st_partial_1"."field"')
    expect(partialOne.parameters).toContain(101)

    // 0 of 3 fields resolved -> fails closed to never / false
    const zeroContext: SearchTokenReadContext = {
      storageMode: 'compact_v2',
      entityTypeIds: new Map([['catalog:catalog_product_variant', 19]]),
      fieldIds: new Map([['other_field', 999]]),
      readKeys: [key1],
    }
    let zeroKind: string | undefined
    const zeroCompiled = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const sub = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_zero',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['alpha'],
          legacyHashes: ['legacy_alpha'],
          recordIdIsUuid: true,
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext: zeroContext,
        })
        zeroKind = sub.kind
        return sub.kind === 'never' ? sql<boolean>`false` : sql<boolean>`true`
      })
      .compile()

    expect(zeroKind).toBe('never')
    expect(zeroCompiled.sql).toContain('where false')
  })

  it('builds legacy multi-field positive subquery with field IN and group by entity_id, field', () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('legacy_v1')

    const compiled = db
      .selectFrom('catalog_product_variants as b')
      .select('b.id')
      .where((eb) => {
        const built = provider.buildMultiFieldPositiveSubquery!(eb, {
          alias: 'st_legacy_mf',
          entity: 'catalog:catalog_product_variant',
          fields: ['name', 'sku', 'barcode'],
          tokens: ['alpha', 'beta'],
          legacyHashes: ['legacy_alpha', 'legacy_beta'],
          tenantId: '00000000-0000-4000-8000-000000000001',
          applyOrganizationScope: (q) => q,
          readContext: null,
        })
        return built.kind === 'subquery' ? sql<boolean>`${sql.ref('b.id')}::text in ${built.subquery}` : sql<boolean>`false`
      })
      .compile()

    expect(compiled.sql).toContain('"st_legacy_mf"."field" in ($')
    expect(compiled.sql).toContain('group by "st_legacy_mf"."entity_id", "st_legacy_mf"."field"')
    expect(compiled.sql).toContain('having count(distinct "st_legacy_mf"."token_hash") >=')
    expect(compiled.parameters).toEqual(expect.arrayContaining(['name', 'sku', 'barcode', 'legacy_alpha', 'legacy_beta', 2]))
  })

  describe('bitmask multi-word HAVING helpers', () => {
    it('emits bit_or/bit_count with equality per single-hash word slot for single-key multi-word queries', () => {
      const hashesByWord = [['101'], ['102'], ['103']]
      const compiled = sql`having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, false)}`.compile(db)

      expect(compiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case ')
      expect(compiled.sql).toContain('when "st"."token_hash" = $1::bigint then $2::integer')
      expect(compiled.sql).toContain('when "st"."token_hash" = $3::bigint then $4::integer')
      expect(compiled.sql).toContain('when "st"."token_hash" = $5::bigint then $6::integer')
      expect(compiled.sql).toContain('end)))::bit(64)), 0) >= $7')
      expect(compiled.sql).not.toContain('= any(')
      expect(compiled.sql).not.toContain('count(distinct')
      expect(compiled.parameters).toEqual(['101', 0, '102', 1, '103', 2, 3])
    })

    it('emits bit_or/bit_count with = any(...::bigint[]) per multi-hash word slot for multi-key queries', () => {
      const hashesByWord = [
        ['101', '201'],
        ['102', '202'],
      ]
      const compiled = sql`having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, true)}`.compile(db)

      expect(compiled.sql).toContain('having coalesce(bit_count((bit_or(1::bigint << (case ')
      expect(compiled.sql).toContain('when "st"."token_hash" = any($1::bigint[]) then $2::integer')
      expect(compiled.sql).toContain('when "st"."token_hash" = any($3::bigint[]) then $4::integer')
      expect(compiled.sql).toContain('end)))::bit(64)), 0) >= $5')
      expect(compiled.sql).not.toContain('count(distinct')
      expect(compiled.parameters).toEqual([['101', '201'], 0, ['102', '202'], 1, 2])
    })

    it('uses bitmask at the 62-word boundary with max word slot 61', () => {
      const hashesByWord = Array.from({ length: MAX_BITMASK_WORD_SLOTS }, (_, i) => [String(1000 + i)])
      const compiled = sql`having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, false)}`.compile(db)

      expect(compiled.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case ')
      expect(compiled.sql).toContain('::bit(64)), 0) >=')
      expect(compiled.sql).not.toContain('count(distinct')
      const slotParams = compiled.parameters.slice(0, -1).filter((_value, idx) => idx % 2 === 1)
      expect(slotParams[0]).toBe(0)
      expect(slotParams[slotParams.length - 1]).toBe(61)
      expect(compiled.parameters[compiled.parameters.length - 1]).toBe(62)
    })

    it('falls back to count(distinct ...) at 63 words for both single-key and multi-key', () => {
      const singleKeyHashes = Array.from({ length: MAX_BITMASK_WORD_SLOTS + 1 }, (_, i) => [String(1000 + i)])
      const singleCompiled = sql`having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), singleKeyHashes, false)}`.compile(db)

      expect(singleCompiled.sql).toBe('having count(distinct "st"."token_hash") >= $1')
      expect(singleCompiled.sql).not.toContain('bit_or(')
      expect(singleCompiled.sql).not.toContain('bit_count(')
      expect(singleCompiled.parameters).toEqual([63])

      const multiKeyHashes = Array.from({ length: MAX_BITMASK_WORD_SLOTS + 1 }, (_, i) => [
        String(1000 + i),
        String(2000 + i),
      ])
      const multiCompiled = sql`having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), multiKeyHashes, true)}`.compile(db)

      expect(multiCompiled.sql).toContain('having count(distinct (case when "st"."token_hash" = any($1::bigint[]) then $2::integer')
      expect(multiCompiled.sql).not.toContain('bit_or(')
      expect(multiCompiled.sql).not.toContain('bit_count(')
      expect(multiCompiled.parameters[multiCompiled.parameters.length - 1]).toBe(63)
    })

    it('returns null::integer defensively when buildCompactWordSlotCaseSql receives an empty array', () => {
      const compiled = sql`select ${buildCompactWordSlotCaseSql(sql.ref('st.token_hash'), [])}`.compile(db)
      expect(compiled.sql).toBe('select null::integer')
    })
  })

  describe('cross-tenant unnest and multi-source compact_v2 HAVING paths', () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const recordId = '00000000-0000-4000-8000-000000000100'

    const createCrossTenantMockDb = (withNullTenant = false) =>
      createCapturingDb((sqlText) => {
        if (sqlText.includes('from "search_token_entity_types"')) {
          return [
            { id: 7, name: 'customers:customer_entity' },
            { id: 8, name: 'customers:customer_person_profile' },
          ]
        }
        if (sqlText.includes('from "search_token_fields"')) {
          return [{ id: 12, name: 'display_name' }]
        }
        if (sqlText.includes('select distinct tenant_id')) {
          return [{ tenant_id: tenantId }]
        }
        if (sqlText.includes('select 1') && sqlText.includes('tenant_id is null')) {
          return withNullTenant ? [{ '?column?': 1 }] : []
        }
        return [{ entity_id: recordId }]
      })

    it('uses bit_or/bit_count on cross-tenant unnest HAVING for 2 and 62 tokens and falls back at 63 tokens', async () => {
      for (const tokenCount of [2, MAX_BITMASK_WORD_SLOTS, MAX_BITMASK_WORD_SLOTS + 1]) {
        const host = createMockHost()
        host.resolveReadKeys = jest.fn(async () => [key1])
        const provider = createPostgresSearchTokenProvider(host)
        provider.setStorageModeForTests('compact_v2')
        const { db: captureDb, executed } = createCrossTenantMockDb(true)
        const tokens = makeTokens(tokenCount)

        const result = await provider.findEntityIds(captureDb, {
          entityType: 'customers:customer_entity',
          tokens,
          legacyHashes: tokens.map((t) => `legacy_${t}`),
          fields: ['display_name'],
          scope: {},
          maxCrossTenantScopes: 500,
        })

        expect(result).toEqual({ matched: true, ids: [recordId] })

        const unnestQuery = executed.find((q) => q.sql.includes('unnest('))
        expect(unnestQuery).toBeDefined()
        const unnestLower = unnestQuery!.sql.toLowerCase()
        const nullTenantQuery = executed.find((q) => q.sql.includes('st.tenant_id is null') && q.sql.includes('group by st.entity_id'))
        expect(nullTenantQuery).toBeDefined()
        const nullLower = nullTenantQuery!.sql.toLowerCase()

        if (tokenCount <= MAX_BITMASK_WORD_SLOTS) {
          expect(unnestLower).toContain('having coalesce(bit_count((bit_or(1::bigint << v.word_slot))::bit(64)), 0) >=')
          expect(unnestLower).not.toContain('count(distinct')
          expect(nullLower).toContain('having coalesce(bit_count((bit_or(1::bigint << (case ')
          expect(nullLower).not.toContain('count(distinct')
        } else {
          expect(unnestLower).toContain('having count(distinct v.word_slot) >=')
          expect(unnestLower).not.toContain('bit_or(')
          expect(unnestLower).not.toContain('bit_count(')
          expect(nullLower).toContain('having count(distinct "st"."token_hash") >=')
          expect(nullLower).not.toContain('bit_or(')
        }
      }
    })

    it('uses bit_or/bit_count on single-tenant findEntityIds and findEntityIdsAcrossSources and falls back at 63 tokens', async () => {
      for (const tokenCount of [2, MAX_BITMASK_WORD_SLOTS + 1]) {
        const host = createMockHost()
        host.resolveReadKeys = jest.fn(async () => [key1])
        const provider = createPostgresSearchTokenProvider(host)
        provider.setStorageModeForTests('compact_v2')
        const { db: captureDb, executed } = createCrossTenantMockDb(false)
        const tokens = makeTokens(tokenCount)

        await provider.findEntityIds(captureDb, {
          entityType: 'customers:customer_entity',
          tokens,
          legacyHashes: tokens.map((t) => `legacy_${t}`),
          fields: ['display_name'],
          scope: { tenantId },
          maxCrossTenantScopes: 500,
        })

        const singleTenantQuery = executed.find((q) => q.sql.includes('group by st.entity_id'))
        expect(singleTenantQuery).toBeDefined()
        if (tokenCount <= MAX_BITMASK_WORD_SLOTS) {
          expect(singleTenantQuery!.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case ')
          expect(singleTenantQuery!.sql).not.toContain('count(distinct')
        } else {
          expect(singleTenantQuery!.sql).toContain('count(distinct "st"."token_hash") >=')
          expect(singleTenantQuery!.sql).not.toContain('bit_or(')
        }

        const { db: crossSourceDb, executed: crossSourceExecuted } = createCrossTenantMockDb(false)
        await provider.findEntityIdsAcrossSources(crossSourceDb, {
          sources: [
            { entityType: 'customers:customer_entity', fields: ['display_name'] },
            { entityType: 'customers:customer_person_profile', fields: ['display_name'] },
          ],
          tokens,
          legacyHashes: tokens.map((t) => `legacy_${t}`),
          scope: { tenantId },
          maxCrossTenantScopes: 500,
        })

        const unionQuery = crossSourceExecuted.find((q) => q.sql.includes('union all'))
        expect(unionQuery).toBeDefined()
        if (tokenCount <= MAX_BITMASK_WORD_SLOTS) {
          expect(unionQuery!.sql).toContain('coalesce(bit_count((bit_or(1::bigint << (case ')
          expect(unionQuery!.sql).not.toContain('count(distinct')
        } else {
          expect(unionQuery!.sql).toContain('count(distinct "combined"."token_hash") >=')
          expect(unionQuery!.sql).not.toContain('bit_or(')
        }
      }
    })

    it('uses bit_or/bit_count on cross-tenant findEntityIdsAcrossSources unnest and null-tenant paths and falls back at 63 tokens', async () => {
      for (const tokenCount of [2, MAX_BITMASK_WORD_SLOTS + 1]) {
        const host = createMockHost()
        host.resolveReadKeys = jest.fn(async () => [key1])
        const provider = createPostgresSearchTokenProvider(host)
        provider.setStorageModeForTests('compact_v2')
        const { db: captureDb, executed } = createCrossTenantMockDb(true)
        const tokens = makeTokens(tokenCount)

        await provider.findEntityIdsAcrossSources(captureDb, {
          sources: [
            { entityType: 'customers:customer_entity', fields: ['display_name'] },
            { entityType: 'customers:customer_person_profile', fields: ['display_name'] },
          ],
          tokens,
          legacyHashes: tokens.map((t) => `legacy_${t}`),
          scope: {},
          maxCrossTenantScopes: 500,
        })

        const unnestUnion = executed.find((q) => q.sql.includes('unnest(') && q.sql.includes('union all'))
        expect(unnestUnion).toBeDefined()
        const nullUnion = executed.find((q) => q.sql.includes('st.tenant_id is null') && q.sql.includes('union all'))
        expect(nullUnion).toBeDefined()

        if (tokenCount <= MAX_BITMASK_WORD_SLOTS) {
          expect(unnestUnion!.sql).toContain('coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0) >=')
          expect(unnestUnion!.sql).not.toContain('count(distinct')
          expect(nullUnion!.sql).toContain('coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0) >=')
          expect(nullUnion!.sql).not.toContain('count(distinct')
        } else {
          expect(unnestUnion!.sql).toContain('count(distinct combined.word_slot) >=')
          expect(unnestUnion!.sql).not.toContain('bit_or(')
          expect(nullUnion!.sql).toContain('count(distinct combined.word_slot) >=')
          expect(nullUnion!.sql).not.toContain('bit_or(')
        }
      }
    })

    it('keeps legacy_v1 multi-word HAVING paths on count(distinct ...)', async () => {
      const provider = createPostgresSearchTokenProvider(createMockHost())
      provider.setStorageModeForTests('legacy_v1')

      const positiveCompiled = db
        .selectFrom('customer_entities as base')
        .select('base.id')
        .where((eb) =>
          provider.buildPositivePredicate(eb, {
            alias: 'st_legacy',
            entity: 'customers:customer_entity',
            field: 'display_name',
            tokens: ['acme', 'corp'],
            legacyHashes: ['legacy_acme', 'legacy_corp'],
            recordIdColumn: 'base.id',
            tenantId,
            applyOrganizationScope: (q) => q,
            readContext: null,
          }),
        )
        .compile()
      expect(positiveCompiled.sql).toContain('count(distinct "st_legacy"."token_hash") >=')
      expect(positiveCompiled.sql).not.toContain('bit_or(')

      const exclusionCompiled = db
        .selectFrom('customer_entities as base')
        .select('base.id')
        .where(
          provider.buildExclusionPredicate({
            expression: sql.ref('base.display_name'),
            entity: 'customers:customer_entity',
            field: 'display_name',
            tokens: ['acme', 'corp'],
            legacyHashes: ['legacy_acme', 'legacy_corp'],
            recordIdColumn: 'base.id',
            recordIdIsUuid: true,
            organizationIdColumn: 'base.organization_id',
            tenantId,
            organizationScope: { ids: ['00000000-0000-4000-8000-000000000010'], includeNull: false },
            readContext: null,
          }),
        )
        .compile()
      expect(exclusionCompiled.sql).toContain('count(distinct token_hash) >=')
      expect(exclusionCompiled.sql).not.toContain('bit_or(')
    })
  })
})
