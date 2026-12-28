import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely'
import {
  createPostgresSearchTokenProvider,
  type SearchTokenHostCallbacks,
  type SearchTokenKeyMaterial,
  type SearchTokenReadContext,
} from '../index'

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
    expect(compiled.sql).toContain('count(distinct (case when')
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
    expect(compiled.sql).toContain('count(distinct (case when')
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
    expect(multiWord.sql).toContain('having count(distinct "st_mf_2"."token_hash") >=')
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
})
