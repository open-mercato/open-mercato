import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import {
  clearSearchTokenKeyCache,
  deriveSearchTokenKey,
  deriveSearchTokenKeySet,
  hashSearchToken,
  resolveSearchTokenWriteKeySet,
} from '@open-mercato/shared/lib/search/tokenKey'
import {
  invalidateSearchTokenStorageModeCache,
  setSearchTokenStorageModeForTests,
} from '@open-mercato/shared/lib/search/storageMode'
import * as searchTokensModule from '@open-mercato/core/modules/query_index/lib/search-tokens'
import { TokenSearchStrategy } from '../strategies/token.strategy'

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  buildQueryIndexSearchScopePredicate: () => jest.requireActual('kysely').sql`true`,
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: async () => ({
    searchableEntityTypes: [
      'customers:customer_person_profile',
      'customers:customer_company_profile',
      'feature_toggles:feature_toggle',
    ],
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: ['feature_toggles:feature_toggle'],
  }),
}))

function createCapturingDb(
  responder: (sqlText: string, parameters: readonly unknown[]) => Array<Record<string, unknown>>,
) {
  const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
  const transactions: string[] = []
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
          streamQuery: async function* () { /* not used */ },
        }),
        beginTransaction: async () => { transactions.push('begin') },
        commitTransaction: async () => { transactions.push('commit') },
        rollbackTransaction: async () => { transactions.push('rollback') },
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, executed, transactions }
}

describe('TokenSearchStrategy compact_v2 3-arm UNION ALL, word_slot rotation, and purge', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    registerSearchModuleConfigs([])
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('compact_v2')
    delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'tenant-fallback-secret'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'instance-global-secret'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    registerSearchModuleConfigs([])
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests(null)
    jest.restoreAllMocks()
  })

  it('builds 3-arm UNION ALL (tenant direct + declarative tokenParentSource + global catalogue) even for superadmin (entityTypes undefined)', async () => {
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'customers:customer_person_profile',
            enabled: true,
            aclFeatures: ['customers.people.view'],
            tokenParentSource: {
              entityId: 'customers:customer_entity',
              joinTable: 'customer_people',
              profileIdColumn: 'id',
              parentIdColumn: 'entity_id',
            },
          },
        ],
      },
    ])

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [
          { id: 1, name: 'customers:customer_entity' },
          { id: 2, name: 'customers:customer_person_profile' },
          { id: 3, name: 'feature_toggles:feature_toggle' },
        ]
      }
      return [
        {
          entity_type: 'customers:customer_person_profile',
          entity_id: '00000000-0000-4000-8000-000000000001',
          organization_id: '00000000-0000-4000-8000-0000000000aa',
          match_count: '2',
        },
      ]
    })

    const strategy = new TokenSearchStrategy(db)
    const results = await strategy.search('Discuss pricing', {
      tenantId: '00000000-0000-4000-8000-000000000099',
      organizationId: '00000000-0000-4000-8000-0000000000aa',
    })

    expect(results).toEqual([
      {
        entityId: 'customers:customer_person_profile',
        recordId: '00000000-0000-4000-8000-000000000001',
        score: 1,
        source: 'tokens',
        organizationId: '00000000-0000-4000-8000-0000000000aa',
      },
    ])

    const mainQuery = executed.find((q) => q.sql.toLowerCase().includes('union all'))
    expect(mainQuery).toBeDefined()
    const sqlLower = mainQuery!.sql.toLowerCase()
    // Arm 1 (tenant direct) + Arm 2 (customer_people tokenParentSource) + Arm 3 (global catalogue tenant_id IS NULL)
    expect(sqlLower.split('union all')).toHaveLength(3)
    expect(sqlLower).toContain('inner join "customer_people" as p')
    expect(sqlLower).toContain('st.tenant_id is null')
    expect(sqlLower).toContain('coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0)')
  })

  it('uses word_slot CASE expression across dual-domain keys during steady-state and dual-key rotation so score never exceeds 1.0', async () => {
    const k1 = deriveSearchTokenKeySet(Buffer.alloc(32, 1), { tenantId: 't-rot' })
    const k2 = deriveSearchTokenKeySet(Buffer.alloc(32, 2), { tenantId: 't-rot' })
    const encryptionService = {
      isEnabled: () => true,
      getReadDeks: async () => [
        { tenantId: 't-rot', key: Buffer.alloc(32, 1).toString('base64') },
        { tenantId: 't-rot', key: Buffer.alloc(32, 2).toString('base64') },
      ],
    }

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [{ id: 2, name: 'customers:customer_person_profile' }]
      }
      return [
        {
          entity_type: 'customers:customer_person_profile',
          entity_id: '00000000-0000-4000-8000-000000000002',
          organization_id: null,
          match_count: '1',
        },
      ]
    })

    const strategy = new TokenSearchStrategy(db, { encryptionService: encryptionService as never })
    const results = await strategy.search('alpha beta', {
      tenantId: 't-rot',
      entityTypes: ['customers:customer_person_profile'],
    })

    expect(results[0]?.score).toBe(0.5)
    expect(results[0]?.score).toBeLessThanOrEqual(1)
    expect(results[0]?.partialMatch).toBe(true)

    const mainQuery = executed.find((q) =>
      q.sql.toLowerCase().includes('coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0)'),
    )
    expect(mainQuery).toBeDefined()
    expect(mainQuery!.sql.toLowerCase()).toContain('case when')

    const alphaExpected = [
      hashSearchToken('alpha', k1.plaintext).hash,
      hashSearchToken('alpha', k1.encrypted).hash,
      hashSearchToken('alpha', k2.plaintext).hash,
      hashSearchToken('alpha', k2.encrypted).hash,
    ]
    const betaExpected = [
      hashSearchToken('beta', k1.plaintext).hash,
      hashSearchToken('beta', k1.encrypted).hash,
      hashSearchToken('beta', k2.plaintext).hash,
      hashSearchToken('beta', k2.encrypted).hash,
    ]
    // Each word gets 4 candidate hashes (2 DEKs x 2 domains) in its word_slot WHEN clause,
    // and the outer ANY() filter receives all 8 distinct hashes.
    expect(mainQuery!.parameters).toContainEqual(alphaExpected)
    expect(mainQuery!.parameters).toContainEqual(betaExpected)
    expect(mainQuery!.parameters).toContainEqual([...alphaExpected, ...betaExpected])
  })

  it('sends both plaintext and encrypted domain hashes in steady-state (1 DEK -> 2 keys) and keeps score <= 1.0', async () => {
    const dek = Buffer.alloc(32, 7)
    const plainKey = deriveSearchTokenKey(dek, { tenantId: 't-steady' }, 'plaintext')
    const encKey = deriveSearchTokenKey(dek, { tenantId: 't-steady' }, 'encrypted')
    expect(plainKey.key.equals(encKey.key)).toBe(false)

    const encryptionService = {
      isEnabled: () => true,
      getReadDeks: async () => [{ tenantId: 't-steady', key: dek.toString('base64') }],
    }

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [{ id: 2, name: 'customers:customer_person_profile' }]
      }
      return [
        {
          entity_type: 'customers:customer_person_profile',
          entity_id: '00000000-0000-4000-8000-000000000003',
          organization_id: null,
          match_count: sqlText.toLowerCase().includes('0::integer as word_slot') ? '1' : '2',
        },
      ]
    })

    const strategy = new TokenSearchStrategy(db, { encryptionService: encryptionService as never })
    const results = await strategy.search('alpha beta', {
      tenantId: 't-steady',
      entityTypes: ['customers:customer_person_profile'],
    })

    expect(results[0]?.score).toBe(1)
    expect(results[0]?.partialMatch).toBeUndefined()

    const mainQuery = executed.find((q) =>
      q.sql.toLowerCase().includes('coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0)'),
    )
    expect(mainQuery).toBeDefined()
    expect(mainQuery!.sql.toLowerCase()).toContain('case when')
    const alphaHashes = [hashSearchToken('alpha', plainKey).hash, hashSearchToken('alpha', encKey).hash]
    const betaHashes = [hashSearchToken('beta', plainKey).hash, hashSearchToken('beta', encKey).hash]
    expect(mainQuery!.parameters).toContainEqual(alphaHashes)
    expect(mainQuery!.parameters).toContainEqual(betaHashes)
    expect(mainQuery!.parameters).toContainEqual([...alphaHashes, ...betaHashes])

    // Single-word query also sends both domain hashes while word_slot collapses to 0::integer (score <= 1.0).
    const beforeSingle = executed.length
    const singleResults = await strategy.search('alpha', {
      tenantId: 't-steady',
      entityTypes: ['customers:customer_person_profile'],
    })
    const singleQuery = executed.slice(beforeSingle).find((q) => q.sql.toLowerCase().includes('as matching_records'))
    expect(singleQuery).toBeDefined()
    expect(singleQuery!.sql.toLowerCase()).toContain('0::integer as word_slot')
    expect(singleQuery!.sql.toLowerCase()).not.toContain('count(distinct')
    expect(singleQuery!.sql.toLowerCase()).not.toContain('bit_or(')
    expect(singleQuery!.parameters).toContainEqual(alphaHashes)
    expect(singleResults).toHaveLength(1)
    expect(singleResults[0]?.score).toBe(1)
    expect(singleResults[0]?.partialMatch).toBeUndefined()
  })

  it('purge serializes compact_v2 and shadow search_tokens_v2 deletes with sorted advisory locks', async () => {
    const idHigh = '00000000-0000-4000-8000-00000000000b'
    const idLow = '00000000-0000-4000-8000-00000000000a'
    const compact = createCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) return [{ id: 17, name: 'demo:item' }]
      if (sqlText.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens"')) {
        return [{ entity_id: idHigh.toUpperCase() }, { entity_id: idLow }]
      }
      return []
    })
    await new TokenSearchStrategy(compact.db).purge('demo:item', 'tenant-1', 'org-1')
    expect(compact.transactions).toEqual(['begin', 'commit'])
    const compactLocks = compact.executed.filter((q) => q.sql.includes('pg_advisory_xact_lock'))
    expect(compactLocks).toHaveLength(1)
    expect(compactLocks[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(compactLocks[0]!.parameters[0]).toEqual([
      `om:st:demo:item:${idLow}`,
      `om:st:demo:item:${idHigh}`,
    ])
    const compactSelect = compact.executed.find((q) =>
      q.sql.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens"'),
    )
    expect(compactSelect?.sql.toLowerCase()).toContain('entity_type = $1::smallint')
    const compactDel = compact.executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(compactDel?.sql.toLowerCase()).toContain('entity_type = $1::smallint')
    expect(compactDel?.parameters).toEqual([17, 'tenant-1', 'org-1', idHigh, idLow])
    expect(compact.executed.indexOf(compactDel!)).toBeGreaterThan(
      compact.executed.indexOf(compactLocks[compactLocks.length - 1]!),
    )

    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const dual = createCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) return [{ id: 17, name: 'demo:item' }]
      if (sqlText.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens_v2"')) {
        return [{ entity_id: idHigh }, { entity_id: idLow }]
      }
      return []
    })
    await new TokenSearchStrategy(dual.db).purge('demo:item', 'tenant-1')
    expect(dual.transactions).toEqual(['begin', 'commit'])
    const legacyDel = dual.executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(legacyDel).toBeDefined()
    expect(legacyDel?.sql.toLowerCase()).not.toContain('::smallint')
    expect(legacyDel?.parameters).toEqual(['demo:item', 'tenant-1'])
    const shadowSelect = dual.executed.find((q) =>
      q.sql.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens_v2"'),
    )
    expect(shadowSelect?.sql.toLowerCase()).toContain('entity_type = $1::smallint')
    const lockQueries = dual.executed.filter((q) => q.sql.includes('pg_advisory_xact_lock'))
    expect(lockQueries).toHaveLength(1)
    expect(lockQueries[0]!.sql.toLowerCase()).toContain('order by 1 asc')
    expect(lockQueries[0]!.parameters[0]).toEqual([
      `om:st:demo:item:${idLow}`,
      `om:st:demo:item:${idHigh}`,
    ])
    const shadowDelIdx = dual.executed.findIndex((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens_v2"'))
    expect(dual.executed[shadowDelIdx]?.sql.toLowerCase()).toContain('entity_type = $1::smallint')
    const lastLockIdx = dual.executed.indexOf(lockQueries[lockQueries.length - 1]!)
    expect(shadowDelIdx).toBeGreaterThan(lastLockIdx)
  })

  it('purge retries in legacy_v1 when ::smallint cast hits PG 42883 after rollback', async () => {
    setSearchTokenStorageModeForTests(null)
    invalidateSearchTokenStorageModeCache()

    let probeCount = 0
    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('pg_catalog.format_type')) {
        probeCount += 1
        return probeCount === 1
          ? [{ token_hash_type: 'bigint', has_shadow: false }]
          : [{ token_hash_type: 'text', has_shadow: false }]
      }
      if (sqlText.includes('search_token_entity_types')) {
        return [{ id: 17, name: 'demo:item' }]
      }
      if (sqlText.toLowerCase().includes('entity_type = $1::smallint')) {
        const err = new Error('operator does not exist: text = smallint') as Error & { code: string }
        err.code = '42883'
        throw err
      }
      return []
    })

    await new TokenSearchStrategy(db).purge('demo:item', 'tenant-1')

    expect(probeCount).toBe(2)
    expect(executed.some((q) => q.sql.toLowerCase().includes('entity_type = $1::smallint'))).toBe(true)
    const fallbackDel = executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(fallbackDel).toBeDefined()
    expect(fallbackDel?.sql.toLowerCase()).not.toContain('::smallint')
    expect(fallbackDel?.parameters).toEqual(['demo:item', 'tenant-1'])
  })

  it('enforces outer excludedEntityTypes text guard in global search even when dictionary lookup misses (5s negative cache window)', async () => {
    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        // Simulate 5s negative cache window: excluded `customers:customer_entity` is not yet in dictionary.
        return [
          { id: 2, name: 'customers:customer_person_profile' },
          { id: 3, name: 'feature_toggles:feature_toggle' },
        ]
      }
      return []
    })

    const strategy = new TokenSearchStrategy(db)
    await strategy.search('ada', {
      tenantId: '00000000-0000-4000-8000-000000000099',
    })

    const globalQuery = executed.find((q) => q.sql.toLowerCase().includes('from ('))
    expect(globalQuery).toBeDefined()
    expect(globalQuery!.sql.toLowerCase()).toMatch(/not \(combined\.entity_type = any\(\$\d+::text\[\]\)\)/)
    expect(globalQuery!.parameters).toContainEqual(['customers:customer_entity'])

    const executedBeforeExplicit = executed.length
    await strategy.search('ada', {
      tenantId: '00000000-0000-4000-8000-000000000099',
      entityTypes: ['customers:customer_person_profile'],
    })
    const explicitQuery = executed.slice(executedBeforeExplicit).find((q) => q.sql.toLowerCase().includes('from ('))
    expect(explicitQuery).toBeDefined()
    expect(explicitQuery!.sql.toLowerCase()).not.toMatch(/not \(combined\.entity_type = any\(\$\d+::text\[\]\)\)/)
  })

  it('includes declarative tokenParentSource UNION ALL arm during legacy_v1_with_shadow cutover', async () => {
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'customers:customer_person_profile',
            enabled: true,
            aclFeatures: ['customers.people.view'],
            tokenParentSource: {
              entityId: 'customers:customer_entity',
              joinTable: 'customer_people',
              profileIdColumn: 'id',
              parentIdColumn: 'entity_id',
            },
          },
        ],
      },
    ])
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const { db, executed } = createCapturingDb(() => [
      {
        entity_type: 'customers:customer_person_profile',
        entity_id: '00000000-0000-4000-8000-000000000009',
        organization_id: 'org-1',
        match_count: '1',
      },
    ])

    const strategy = new TokenSearchStrategy(db)
    const results = await strategy.search('Lovelace', {
      tenantId: 'tenant-1',
      organizationIds: ['org-1'],
    })

    expect(results).toHaveLength(1)
    expect(results[0]?.entityId).toBe('customers:customer_person_profile')
    const unionQuery = executed.find((q) => q.sql.toLowerCase().includes('union all'))
    expect(unionQuery).toBeDefined()
    expect(unionQuery!.sql.toLowerCase()).toContain('inner join "customer_people" as p')
    expect(unionQuery!.sql.toLowerCase()).toContain('"p"."entity_id"::text = st.entity_id')
    expect(unionQuery!.sql.toLowerCase()).toContain('as matching_records')
    expect(unionQuery!.sql.toLowerCase()).toMatch(/offset 0\s*\) as matching_records/)
    expect(unionQuery!.sql.toLowerCase()).not.toContain('count(distinct')

    const executedBeforeMultiWord = executed.length
    await strategy.search('Ada Lovelace', {
      tenantId: 'tenant-1',
      organizationIds: ['org-1'],
    })
    const multiWordQuery = executed.slice(executedBeforeMultiWord).find((q) => q.sql.toLowerCase().includes('union all'))
    expect(multiWordQuery).toBeDefined()
    expect(multiWordQuery!.sql.toLowerCase()).toContain('count(distinct combined.token_hash) desc')
    expect(multiWordQuery!.sql.toLowerCase()).not.toContain('matching_records')
  })

  it('M6: delete() omits organization_id predicate so org-scoped tokens are removed in compact_v2 and legacy_v1', async () => {
    const recordId = '00000000-0000-4000-8000-000000000042'
    const tenantId = '00000000-0000-4000-8000-000000000099'

    const compact = createCapturingDb((sqlText) => {
      if (sqlText.includes('search_token_entity_types')) {
        return [{ id: 2, name: 'customers:customer_person_profile' }]
      }
      return []
    })
    await new TokenSearchStrategy(compact.db).delete('customers:customer_person_profile', recordId, tenantId)
    const compactDel = compact.executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(compactDel).toBeDefined()
    expect(compactDel!.sql.toLowerCase()).not.toContain('organization_id')
    expect(compactDel!.sql.toLowerCase()).toContain('"tenant_id" =')
    expect(compactDel!.parameters).toEqual([2, recordId, tenantId])

    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('legacy_v1')
    const legacy = createCapturingDb(() => [])
    await new TokenSearchStrategy(legacy.db).delete('customers:customer_person_profile', recordId, tenantId)
    const legacyDel = legacy.executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(legacyDel).toBeDefined()
    expect(legacyDel!.sql.toLowerCase()).not.toContain('organization_id')
    expect(legacyDel!.sql.toLowerCase()).toContain('"tenant_id" =')
    expect(legacyDel!.parameters).toEqual(['customers:customer_person_profile', recordId, tenantId])
  })

  it('M6: bulkIndex() scopes compact_v2 deletes and compares to doc fields so l10n:* tokens are preserved', async () => {
    const recordId = '00000000-0000-4000-8000-000000000055'
    const tenantId = '00000000-0000-4000-8000-000000000099'
    const orgId = '00000000-0000-4000-8000-0000000000aa'

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [{ id: 2, name: 'customers:customer_person_profile' }]
      }
      if (sqlText.includes('from "search_token_fields"')) {
        return [{ id: 7, name: 'first_name' }]
      }
      return []
    })

    const strategy = new TokenSearchStrategy(db, {
      encryptionService: {
        getEncryptedFieldNames: async () => ['first_name'],
        getDek: async () => ({ tenantId, key: Buffer.alloc(32, 0x33).toString('base64') }),
      } as any,
    })
    await strategy.bulkIndex([
      {
        entityId: 'customers:customer_person_profile',
        recordId,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Ada' },
      },
    ])

    const countQuery = executed.find((q) => q.sql.toLowerCase().includes('count(*)') && q.sql.includes('"search_tokens"'))
    expect(countQuery).toBeDefined()
    expect(countQuery!.sql.toLowerCase()).toContain('"field" in')
    expect(countQuery!.parameters).toContain(7)

    const deleteQuery = executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(deleteQuery).toBeDefined()
    expect(deleteQuery!.sql.toLowerCase()).toContain('"field" in')
    expect(deleteQuery!.parameters).toContain(7)
  })

  it('index() and bulkIndex() always resolve encrypted base fields via getEncryptedFieldNames when TENANT_DATA_ENCRYPTION is enabled, even with zero enum/meta fields', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantId = '00000000-0000-4000-8000-000000000099'
    const orgId = '00000000-0000-4000-8000-0000000000aa'
    const recordId1 = '00000000-0000-4000-8000-000000000061'
    const recordId2 = '00000000-0000-4000-8000-000000000062'

    const getEncryptedFieldNames = jest.fn(async () => ['first_name', 'primaryEmail'])
    const replaceSingleSpy = jest
      .spyOn(searchTokensModule, 'replaceSearchTokensForRecord')
      .mockResolvedValue(undefined)
    const replaceBatchSpy = jest
      .spyOn(searchTokensModule, 'replaceSearchTokensForBatch')
      .mockResolvedValue(undefined)

    const { db } = createCapturingDb(() => [])
    const strategy = new TokenSearchStrategy(db, {
      encryptionService: { getEncryptedFieldNames } as never,
    })

    // Doc has zero enum/metadata fields (only `first_name` and `title`)
    await strategy.index({
      entityId: 'customers:customer_person_profile',
      recordId: recordId1,
      tenantId,
      organizationId: orgId,
      fields: { first_name: 'Ada', title: 'Engineer' },
    })

    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'customers:customer_person_profile',
      tenantId,
      orgId,
      { ignoreRuntimeHealth: true },
    )
    expect(replaceSingleSpy).toHaveBeenCalledTimes(1)
    const singlePayload = replaceSingleSpy.mock.calls[0]![1]
    expect(singlePayload.encryptedFields).toBeInstanceOf(Set)
    expect(singlePayload.encryptedFields!.has('first_name')).toBe(true)
    expect(singlePayload.encryptedFields!.has('firstname')).toBe(true)
    expect(singlePayload.encryptedFields!.has('primary_email')).toBe(true)
    expect(singlePayload.encryptedFields!.has('primaryemail')).toBe(true)

    getEncryptedFieldNames.mockClear()

    // bulkIndex() with two records of the same entity+tenant calls getEncryptedFieldNames once (cached per batch)
    await strategy.bulkIndex([
      {
        entityId: 'customers:customer_person_profile',
        recordId: recordId1,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Ada' },
      },
      {
        entityId: 'customers:customer_person_profile',
        recordId: recordId2,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Grace' },
      },
    ])

    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(replaceBatchSpy).toHaveBeenCalledTimes(1)
    const batchPayloads = replaceBatchSpy.mock.calls[0]![1]
    expect(batchPayloads).toHaveLength(2)
    for (const payload of batchPayloads) {
      expect(payload.encryptedFields).toBeInstanceOf(Set)
      expect(payload.encryptedFields!.has('first_name')).toBe(true)
      expect(payload.encryptedFields!.has('primary_email')).toBe(true)
    }

    // Without encryptionService while encryption is enabled, fail closed with encryptedFields: null
    replaceSingleSpy.mockClear()
    const strategyWithoutLookup = new TokenSearchStrategy(db)
    await strategyWithoutLookup.index({
      entityId: 'customers:customer_person_profile',
      recordId: recordId1,
      tenantId,
      organizationId: orgId,
      fields: { first_name: 'Ada' },
    })
    expect(replaceSingleSpy.mock.calls[0]![1].encryptedFields).toBeNull()
  })

  it('gates custom-field def.encrypted and base getEncryptedFieldNames lookup on isTenantDataEncryptionEnabled()', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000099'
    const orgId = '00000000-0000-4000-8000-0000000000aa'
    const recordId = '00000000-0000-4000-8000-000000000077'

    const getEncryptedFieldNames = jest.fn(async () => ['first_name'])
    const replaceSingleSpy = jest
      .spyOn(searchTokensModule, 'replaceSearchTokensForRecord')
      .mockResolvedValue(undefined)
    const replaceBatchSpy = jest
      .spyOn(searchTokensModule, 'replaceSearchTokensForBatch')
      .mockResolvedValue(undefined)

    const { db } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        return [
          {
            key: 'secret_note',
            kind: 'multiline',
            config_json: { encrypted: true },
            organization_id: null,
            tenant_id: tenantId,
            updated_at: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]
      }
      return []
    })

    const strategy = new TokenSearchStrategy(db, {
      encryptionService: { getEncryptedFieldNames } as never,
    })

    // Encryption ON: both base encrypted fields and cf:secret_note (def.encrypted === true) are included
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    await strategy.index({
      entityId: 'customers:customer_person_profile',
      recordId,
      tenantId,
      organizationId: orgId,
      fields: { first_name: 'Ada', cf_secret_note: 'classified' },
    })
    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    const onPayload = replaceSingleSpy.mock.calls[0]![1]
    expect(onPayload.encryptedFields).toBeInstanceOf(Set)
    expect(onPayload.encryptedFields!.has('first_name')).toBe(true)
    expect(onPayload.encryptedFields!.has('cf:secret_note')).toBe(true)
    expect(onPayload.multilineCustomFields?.has('cf:secret_note')).toBe(true)

    // Encryption OFF: def.encrypted is gated off (not added to encryptedFields) and getEncryptedFieldNames is skipped,
    // while multilineCustomFields still tracks def.kind === 'multiline'.
    getEncryptedFieldNames.mockClear()
    replaceSingleSpy.mockClear()
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    await strategy.index({
      entityId: 'customers:customer_person_profile',
      recordId,
      tenantId,
      organizationId: orgId,
      fields: { first_name: 'Ada', cf_secret_note: 'plaintext-now' },
    })
    expect(getEncryptedFieldNames).not.toHaveBeenCalled()
    const offPayload = replaceSingleSpy.mock.calls[0]![1]
    expect(offPayload.encryptedFields).toBeInstanceOf(Set)
    expect(offPayload.encryptedFields!.size).toBe(0)
    expect(offPayload.multilineCustomFields?.has('cf:secret_note')).toBe(true)

    await strategy.bulkIndex([
      {
        entityId: 'customers:customer_person_profile',
        recordId,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Ada', cf_secret_note: 'plaintext-now' },
      },
    ])
    expect(getEncryptedFieldNames).not.toHaveBeenCalled()
    const offBatchPayload = replaceBatchSpy.mock.calls[0]![1][0]!
    expect(offBatchPayload.encryptedFields).toBeInstanceOf(Set)
    expect(offBatchPayload.encryptedFields!.size).toBe(0)
    expect(offBatchPayload.multilineCustomFields?.has('cf:secret_note')).toBe(true)
  })

  it('preserves org-scoped encrypted custom fields and org-scoped encryption_maps without cross-org leakage (#11995)', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000099'
    const orgA = '00000000-0000-4000-8000-0000000000a1'
    const orgB = '00000000-0000-4000-8000-0000000000b2'
    const recordIdA = '00000000-0000-4000-8000-000000000071'
    const recordIdB = '00000000-0000-4000-8000-000000000072'

    const getEncryptedFieldNames = jest.fn(async (_entityId: string, _tenantId: string | null | undefined, organizationId?: string | null) => {
      return organizationId === orgA ? ['first_name', 'org_a_secret'] : ['first_name']
    })
    const replaceBatchSpy = jest
      .spyOn(searchTokensModule, 'replaceSearchTokensForBatch')
      .mockResolvedValue(undefined)

    const { db } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        return [
          {
            key: 'org_secret',
            kind: 'text',
            config_json: { encrypted: true },
            organization_id: orgA,
            tenant_id: tenantId,
            updated_at: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]
      }
      return []
    })

    const strategy = new TokenSearchStrategy(db, {
      encryptionService: { getEncryptedFieldNames } as never,
    })

    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    await strategy.bulkIndex([
      {
        entityId: 'customers:customer_person_profile',
        recordId: recordIdA,
        tenantId,
        organizationId: orgA,
        fields: { first_name: 'Ada', org_a_secret: 'classified', cf_org_secret: 'org-a-only' },
      },
      {
        entityId: 'customers:customer_person_profile',
        recordId: recordIdB,
        tenantId,
        organizationId: orgB,
        fields: { first_name: 'Bob', org_a_secret: 'plain-in-b', cf_org_secret: 'plain-in-b' },
      },
    ])

    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'customers:customer_person_profile',
      tenantId,
      orgA,
      { ignoreRuntimeHealth: true },
    )
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'customers:customer_person_profile',
      tenantId,
      orgB,
      { ignoreRuntimeHealth: true },
    )

    const payloads = replaceBatchSpy.mock.calls[0]![1]
    const payloadA = payloads.find((p) => p.recordId === recordIdA)!
    const payloadB = payloads.find((p) => p.recordId === recordIdB)!
    expect(payloadA.encryptedFields?.has('org_a_secret')).toBe(true)
    expect(payloadA.encryptedFields?.has('cf:org_secret')).toBe(true)
    expect(payloadB.encryptedFields?.has('org_a_secret')).toBe(false)
    expect(payloadB.encryptedFields?.has('cf:org_secret')).toBe(false)
  })
})

type CapturedInsertRow = {
  token_hash: string
  tenant_id: string | null
  organization_id: string | null
  entity_id: string
  entity_type: number
  field: number
  key_version: number
}

function parseInsertedCompactTokenRows(
  executed: ReadonlyArray<{ sql: string; parameters: readonly unknown[] }>,
  tableName: 'search_tokens' | 'search_tokens_v2' = 'search_tokens',
): CapturedInsertRow[] {
  const rows: CapturedInsertRow[] = []
  const prefix = `insert into "${tableName}" (`
  for (const query of executed) {
    const lower = query.sql.toLowerCase()
    if (!lower.startsWith(prefix)) continue
    const colStart = query.sql.indexOf('(')
    const colEnd = query.sql.indexOf(')', colStart)
    const cols = query.sql
      .slice(colStart + 1, colEnd)
      .split(',')
      .map((col) => col.trim().replace(/^"|"$/g, ''))
    // `created_at` uses raw `now()` (not a bound parameter), so bound columns exclude it.
    const boundCols = cols.filter((col) => col !== 'created_at')
    const stride = boundCols.length
    for (let i = 0; i < query.parameters.length; i += stride) {
      const row: Record<string, unknown> = {}
      for (let c = 0; c < stride; c += 1) {
        row[boundCols[c]!] = query.parameters[i + c]
      }
      rows.push(row as CapturedInsertRow)
    }
  }
  return rows
}

describe('TokenSearchStrategy H1 org-scoped custom_field_defs & M6 transaction safety', () => {
  const originalEnv = { ...process.env }

  const createStubEncryptionService = (options?: {
    encryptedBaseFields?: string[]
    dekBytes?: Buffer
  }) => {
    const dekBytes = options?.dekBytes ?? Buffer.alloc(32, 0x33)
    const encryptedBaseFields = options?.encryptedBaseFields ?? []
    return {
      getEncryptedFieldNames: async () => encryptedBaseFields,
      getDek: async (tenantId: string) => ({
        tenantId,
        key: dekBytes.toString('base64'),
      }),
    }
  }

  beforeEach(() => {
    registerSearchModuleConfigs([])
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('compact_v2')
    delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
    delete process.env.OM_SEARCH_LONG_TEXT_PARTIALS
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'true'
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'tenant-fallback-secret'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'instance-global-secret'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    registerSearchModuleConfigs([])
    clearSearchTokenDictionaryCache()
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests(null)
    jest.restoreAllMocks()
  })

  it('H1: org-scoped encrypted CF matching enumFields retains tokens in index() and bulkIndex()', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantId = '00000000-0000-4000-8000-000000000101'
    const orgId = '00000000-0000-4000-8000-000000000201'
    const recordId1 = '00000000-0000-4000-8000-000000000301'
    const recordId2 = '00000000-0000-4000-8000-000000000302'

    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId,
            enabled: true,
            aclFeatures: ['customers.people.view'],
            fieldPolicy: {
              enumFields: ['cf:tier_code'],
            },
          },
        ],
      },
    ])

    const cfDefRows = [
      {
        key: 'tier_code',
        kind: 'text',
        config_json: { encrypted: true },
        organization_id: orgId,
        tenant_id: tenantId,
        updated_at: null,
      },
    ]

    const makeDb = () => createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) return cfDefRows
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) {
        return [
          { id: 10, name: 'first_name' },
          { id: 11, name: 'cf:tier_code' },
        ]
      }
      return []
    })

    // 1. index() path
    const dekBytes = Buffer.alloc(32, 0x41)
    const keySet = deriveSearchTokenKeySet(dekBytes, { tenantId })
    const encryptionService = createStubEncryptionService({ dekBytes })
    const single = makeDb()
    await new TokenSearchStrategy(single.db, { encryptionService: encryptionService as any }).index({
      entityId,
      recordId: recordId1,
      tenantId,
      organizationId: orgId,
      fields: { first_name: 'Ada', cf_tier_code: 'platinum' },
    })

    const singleCfQuery = single.executed.find((q) => q.sql.includes('from "custom_field_defs"'))
    expect(singleCfQuery).toBeDefined()
    expect(singleCfQuery!.sql.toLowerCase()).toContain('"organization_id" in')
    expect(singleCfQuery!.sql.toLowerCase()).toContain('"organization_id" is null')
    expect(singleCfQuery!.parameters).toContain(orgId)

    const singleInserted = parseInsertedCompactTokenRows(single.executed)
    const singleTierRows = singleInserted.filter((row) => row.field === 11)
    const singleFirstNameRows = singleInserted.filter((row) => row.field === 10)
    expect(singleTierRows.length).toBeGreaterThan(0)
    expect(singleTierRows.every((row) => row.organization_id === orgId && row.tenant_id === tenantId)).toBe(true)
    // Encrypted CF uses the encrypted HKDF domain, while unencrypted base field uses the plaintext domain.
    expect(singleTierRows.map((row) => row.token_hash)).toContain(hashSearchToken('platinum', keySet.encrypted).hash)
    expect(singleTierRows.map((row) => row.token_hash)).not.toContain(hashSearchToken('platinum', keySet.plaintext).hash)
    expect(singleFirstNameRows.map((row) => row.token_hash)).toContain(hashSearchToken('ada', keySet.plaintext).hash)
    expect(singleFirstNameRows.map((row) => row.token_hash)).not.toContain(hashSearchToken('ada', keySet.encrypted).hash)

    // 2. bulkIndex() path
    clearSearchTokenDictionaryCache()
    const batch = makeDb()
    await new TokenSearchStrategy(batch.db, { encryptionService: encryptionService as any }).bulkIndex([
      {
        entityId,
        recordId: recordId2,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Grace', cf_tier_code: 'diamond' },
      },
    ])

    const batchCfQuery = batch.executed.find((q) => q.sql.includes('from "custom_field_defs"'))
    expect(batchCfQuery).toBeDefined()
    expect(batchCfQuery!.sql.toLowerCase()).toContain('"organization_id" in')
    expect(batchCfQuery!.parameters).toContain(orgId)

    const batchInserted = parseInsertedCompactTokenRows(batch.executed)
    const batchTierRows = batchInserted.filter((row) => row.field === 11)
    const batchFirstNameRows = batchInserted.filter((row) => row.field === 10)
    expect(batchTierRows.length).toBeGreaterThan(0)
    expect(batchTierRows.every((row) => row.entity_id === recordId2 && row.organization_id === orgId)).toBe(true)
    expect(batchTierRows.map((row) => row.token_hash)).toContain(hashSearchToken('diamond', keySet.encrypted).hash)
    expect(batchTierRows.map((row) => row.token_hash)).not.toContain(hashSearchToken('diamond', keySet.plaintext).hash)
    expect(batchFirstNameRows.map((row) => row.token_hash)).toContain(hashSearchToken('grace', keySet.plaintext).hash)
    expect(batchFirstNameRows.map((row) => row.token_hash)).not.toContain(hashSearchToken('grace', keySet.encrypted).hash)
  })

  it('H1: org-scoped multiline CF uses whole-word tokenization (no prefix expansion) while non-multiline org keeps partials', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantId = '00000000-0000-4000-8000-000000000102'
    const orgMultiline = '00000000-0000-4000-8000-000000000202'
    const orgPlain = '00000000-0000-4000-8000-000000000203'
    const recMultiline = '00000000-0000-4000-8000-000000000303'
    const recPlain = '00000000-0000-4000-8000-000000000304'

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        return [
          {
            key: 'bio',
            kind: 'multiline',
            config_json: {},
            organization_id: orgMultiline,
            tenant_id: tenantId,
            updated_at: null,
          },
        ]
      }
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) return [{ id: 12, name: 'cf:bio' }]
      return []
    })

    const dekBytes = Buffer.alloc(32, 0x42)
    const keySet = deriveSearchTokenKeySet(dekBytes, { tenantId })
    const encryptionService = createStubEncryptionService({ dekBytes })
    const strategy = new TokenSearchStrategy(db, { encryptionService: encryptionService as any })
    await strategy.bulkIndex([
      {
        entityId,
        recordId: recMultiline,
        tenantId,
        organizationId: orgMultiline,
        fields: { cf_bio: 'elephant' },
      },
      {
        entityId,
        recordId: recPlain,
        tenantId,
        organizationId: orgPlain,
        fields: { cf_bio: 'elephant' },
      },
    ])

    const inserted = parseInsertedCompactTokenRows(executed)
    const multilineRows = inserted.filter((row) => row.entity_id === recMultiline && row.field === 12)
    const plainRows = inserted.filter((row) => row.entity_id === recPlain && row.field === 12)

    // Whole-word only for orgMultiline: just 'elephant' (1 token) in plaintext domain
    expect(multilineRows).toHaveLength(1)
    expect(multilineRows[0]!.token_hash).toBe(hashSearchToken('elephant', keySet.plaintext).hash)
    expect(multilineRows[0]!.token_hash).not.toBe(hashSearchToken('elephant', keySet.encrypted).hash)
    // Prefix expansion for orgPlain ('ele', 'elep', 'eleph', 'elepha', 'elephan', 'elephant' = 6 tokens)
    expect(plainRows.length).toBeGreaterThan(1)
    expect(plainRows.map((row) => row.token_hash)).toContain(hashSearchToken('elephant', keySet.plaintext).hash)
    expect(plainRows.map((row) => row.token_hash)).not.toContain(hashSearchToken('elephant', keySet.encrypted).hash)

    // Verify single-record index() also honors org-scoped multiline CF
    const single = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        return [
          {
            key: 'bio',
            kind: 'multiline',
            config_json: {},
            organization_id: orgMultiline,
            tenant_id: tenantId,
            updated_at: null,
          },
        ]
      }
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) return [{ id: 12, name: 'cf:bio' }]
      return []
    })
    await new TokenSearchStrategy(single.db, { encryptionService: encryptionService as any }).index({
      entityId,
      recordId: recMultiline,
      tenantId,
      organizationId: orgMultiline,
      fields: { cf_bio: 'elephant' },
    })
    const singleInserted = parseInsertedCompactTokenRows(single.executed).filter((row) => row.field === 12)
    expect(singleInserted).toHaveLength(1)
    expect(singleInserted[0]!.token_hash).toBe(hashSearchToken('elephant', keySet.plaintext).hash)
  })

  it('H1: multi-tenant bulkIndex does not bleed Tenant A CF definitions (tenant-scoped or org-scoped) into Tenant B', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantA = '00000000-0000-4000-8000-000000000111'
    const tenantB = '00000000-0000-4000-8000-000000000222'
    const orgA = '00000000-0000-4000-8000-000000000a01'
    const orgB = '00000000-0000-4000-8000-000000000b01'
    const recA = '00000000-0000-4000-8000-000000000a99'
    const recAOtherOrg = '00000000-0000-4000-8000-000000000a98'
    const orgA2 = '00000000-0000-4000-8000-000000000a02'
    const recB = '00000000-0000-4000-8000-000000000b99'

    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId,
            enabled: true,
            aclFeatures: ['customers.people.view'],
            fieldPolicy: {
              enumFields: ['cf:tier_code'],
            },
          },
        ],
      },
    ])

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        // Only Tenant A has definitions (one tenant-scoped encrypted, one org-scoped multiline on orgA).
        return [
          {
            key: 'tier_code',
            kind: 'text',
            config_json: { encrypted: true },
            organization_id: null,
            tenant_id: tenantA,
            updated_at: null,
          },
          {
            key: 'bio',
            kind: 'multiline',
            config_json: {},
            organization_id: orgA,
            tenant_id: tenantA,
            updated_at: null,
          },
        ]
      }
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) {
        return [
          { id: 21, name: 'cf:tier_code' },
          { id: 22, name: 'cf:bio' },
        ]
      }
      return []
    })

    const dekBytes = Buffer.alloc(32, 0x43)
    const keySetA = deriveSearchTokenKeySet(dekBytes, { tenantId: tenantA })
    const keySetB = deriveSearchTokenKeySet(dekBytes, { tenantId: tenantB })
    const encryptionService = createStubEncryptionService({ dekBytes })

    await new TokenSearchStrategy(db, { encryptionService: encryptionService as any }).bulkIndex([
      {
        entityId,
        recordId: recA,
        tenantId: tenantA,
        organizationId: orgA,
        fields: { cf_tier_code: 'platinum', cf_bio: 'elephant' },
      },
      {
        entityId,
        recordId: recAOtherOrg,
        tenantId: tenantA,
        organizationId: orgA2,
        fields: { cf_tier_code: 'platinum', cf_bio: 'elephant' },
      },
      {
        entityId,
        recordId: recB,
        tenantId: tenantB,
        organizationId: orgB,
        fields: { cf_tier_code: 'platinum', cf_bio: 'elephant' },
      },
    ])

    const inserted = parseInsertedCompactTokenRows(executed)

    // Tenant A / orgA: retains tenant-scoped encrypted enum CF (encrypted HKDF domain) + orgA whole-word multiline CF (plaintext HKDF domain)
    const tenantATier = inserted.filter((row) => row.entity_id === recA && row.field === 21)
    const tenantABio = inserted.filter((row) => row.entity_id === recA && row.field === 22)
    expect(tenantATier.length).toBeGreaterThan(0)
    expect(tenantATier.map((row) => row.token_hash)).toContain(hashSearchToken('platinum', keySetA.encrypted).hash)
    expect(tenantATier.map((row) => row.token_hash)).not.toContain(hashSearchToken('platinum', keySetA.plaintext).hash)
    expect(tenantABio).toHaveLength(1)
    expect(tenantABio[0]!.token_hash).toBe(hashSearchToken('elephant', keySetA.plaintext).hash)
    expect(tenantABio[0]!.token_hash).not.toBe(hashSearchToken('elephant', keySetA.encrypted).hash)

    // Tenant A / orgA2: inherits tenant-scoped encrypted enum CF (encrypted HKDF domain), but orgA's multiline def does NOT bleed into orgA2
    const tenantA2Tier = inserted.filter((row) => row.entity_id === recAOtherOrg && row.field === 21)
    const tenantA2Bio = inserted.filter((row) => row.entity_id === recAOtherOrg && row.field === 22)
    expect(tenantA2Tier.length).toBeGreaterThan(0)
    expect(tenantA2Tier.map((row) => row.token_hash)).toContain(hashSearchToken('platinum', keySetA.encrypted).hash)
    expect(tenantA2Tier.map((row) => row.token_hash)).not.toContain(hashSearchToken('platinum', keySetA.plaintext).hash)
    expect(tenantA2Bio.length).toBeGreaterThan(1)
    expect(tenantA2Bio.map((row) => row.token_hash)).toContain(hashSearchToken('elephant', keySetA.plaintext).hash)
    expect(tenantA2Bio.map((row) => row.token_hash)).not.toContain(hashSearchToken('elephant', keySetA.encrypted).hash)

    // Tenant B: enum CF omitted (NOT encrypted for Tenant B) + prefix-expanded bio in Tenant B's plaintext HKDF domain
    const tenantBTier = inserted.filter((row) => row.entity_id === recB && row.field === 21)
    const tenantBBio = inserted.filter((row) => row.entity_id === recB && row.field === 22)
    expect(tenantBTier).toHaveLength(0)
    expect(tenantBBio.length).toBeGreaterThan(1)
    expect(tenantBBio.map((row) => row.token_hash)).toContain(hashSearchToken('elephant', keySetB.plaintext).hash)
    expect(tenantBBio.map((row) => row.token_hash)).not.toContain(hashSearchToken('elephant', keySetB.encrypted).hash)
    expect(tenantBBio.map((row) => row.token_hash)).not.toContain(hashSearchToken('elephant', keySetA.plaintext).hash)
  })

  it('M6: already-transactional db (isTransaction: true) executes index, bulkIndex, delete, and purge without nested db.transaction()', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantId = '00000000-0000-4000-8000-000000000150'
    const orgId = '00000000-0000-4000-8000-000000000250'
    const recId1 = '00000000-0000-4000-8000-000000000351'
    const recId2 = '00000000-0000-4000-8000-000000000352'

    const { db, executed, transactions } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        return [
          {
            key: 'bio',
            kind: 'multiline',
            config_json: {},
            organization_id: orgId,
            tenant_id: tenantId,
            updated_at: null,
          },
        ]
      }
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) {
        return [
          { id: 30, name: 'first_name' },
          { id: 31, name: 'cf:bio' },
        ]
      }
      if (sqlText.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens"')) {
        return [{ entity_id: recId1 }, { entity_id: recId2 }]
      }
      return []
    })

    const encryptionService = createStubEncryptionService()
    await db.transaction().execute(async (trx) => {
      expect(trx.isTransaction).toBe(true)
      const strategy = new TokenSearchStrategy(trx, { encryptionService: encryptionService as any })

      await strategy.index({
        entityId,
        recordId: recId1,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Ada', cf_bio: 'elephant' },
      })

      await strategy.bulkIndex([
        {
          entityId,
          recordId: recId2,
          tenantId,
          organizationId: orgId,
          fields: { first_name: 'Grace', cf_bio: 'elephant' },
        },
      ])

      await strategy.delete(entityId, recId1, tenantId)
      await strategy.purge(entityId, tenantId, orgId)
    })

    // Only the single outer transaction began and committed — zero nested db.transaction() errors
    expect(transactions).toEqual(['begin', 'commit'])
    const savepoints = executed.filter((q) => q.sql.toUpperCase().startsWith('SAVEPOINT OM_TOKEN_STRATEGY_CF_DEFS'))
    const releases = executed.filter((q) => q.sql.toUpperCase().startsWith('RELEASE SAVEPOINT OM_TOKEN_STRATEGY_CF_DEFS'))
    expect(savepoints).toHaveLength(2)
    expect(releases).toHaveLength(2)
    expect(executed.filter((q) => q.sql.includes('pg_advisory_xact_lock')).length).toBeGreaterThanOrEqual(4)

    // Also verify legacy_v1_with_shadow executes index, bulkIndex, delete, and purge inside an active tx
    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const dual = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) return []
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) return [{ id: 30, name: 'first_name' }]
      if (sqlText.toLowerCase().startsWith('select distinct "entity_id" from "search_tokens_v2"')) {
        return [{ entity_id: recId1 }]
      }
      return []
    })
    await dual.db.transaction().execute(async (trx) => {
      const strategy = new TokenSearchStrategy(trx, { encryptionService: encryptionService as any })
      await strategy.index({
        entityId,
        recordId: recId1,
        tenantId,
        organizationId: orgId,
        fields: { first_name: 'Ada' },
      })
      await strategy.bulkIndex([
        {
          entityId,
          recordId: recId2,
          tenantId,
          organizationId: orgId,
          fields: { first_name: 'Grace' },
        },
      ])
      await strategy.delete(entityId, recId1, tenantId)
      await strategy.purge(entityId, tenantId, orgId)
    })
    expect(dual.transactions).toEqual(['begin', 'commit'])
  })

  it('M6: CF query error inside isTransaction: true rolls back SAVEPOINT and fails closed without poisoning the outer tx', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantId = '00000000-0000-4000-8000-000000000160'
    const orgId = '00000000-0000-4000-8000-000000000260'
    const recId = '00000000-0000-4000-8000-000000000360'

    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId,
            enabled: true,
            aclFeatures: ['customers.people.view'],
            fieldPolicy: {
              enumFields: ['cf:tier_code'],
            },
          },
        ],
      },
    ])

    const { db, executed, transactions } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        const err = new Error('relation "custom_field_defs" does not exist') as Error & { code: string }
        err.code = '42P01'
        throw err
      }
      if (sqlText.includes('from "search_token_entity_types"')) return [{ id: 2, name: entityId }]
      if (sqlText.includes('from "search_token_fields"')) return [{ id: 40, name: 'cf:tier_code' }]
      return []
    })

    const encryptionService = createStubEncryptionService()
    await db.transaction().execute(async (trx) => {
      await expect(
        new TokenSearchStrategy(trx, { encryptionService: encryptionService as any }).index({
          entityId,
          recordId: recId,
          tenantId,
          organizationId: orgId,
          fields: { cf_tier_code: 'platinum' },
        }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    })

    // Catching EncryptionUnavailableError lets the outer transaction commit cleanly without 25P02
    expect(transactions).toEqual(['begin', 'commit'])
    const sqlTexts = executed.map((q) => q.sql.toUpperCase())
    const spIdx = sqlTexts.findIndex((s) => s.startsWith('SAVEPOINT OM_TOKEN_STRATEGY_CF_DEFS'))
    const rbIdx = sqlTexts.findIndex((s) => s.startsWith('ROLLBACK TO SAVEPOINT OM_TOKEN_STRATEGY_CF_DEFS'))
    const relIdx = sqlTexts.findIndex((s) => s.startsWith('RELEASE SAVEPOINT OM_TOKEN_STRATEGY_CF_DEFS'))
    expect(spIdx).toBeGreaterThanOrEqual(0)
    expect(rbIdx).toBeGreaterThan(spIdx)
    expect(relIdx).toBeGreaterThan(rbIdx)

    // Fail-closed (#11995): zero INSERT or DELETE mutations hit search_tokens when CF metadata cannot be loaded
    expect(parseInsertedCompactTokenRows(executed)).toHaveLength(0)
    expect(
      executed.filter((q) => /^\s*(insert|delete)\b/i.test(q.sql) && q.sql.toLowerCase().includes('"search_tokens"')),
    ).toHaveLength(0)
  })

  it('M6: rethrows CF query error inside isTransaction: true when SAVEPOINT cannot recover the outer transaction', async () => {
    const entityId = 'customers:customer_person_profile'
    const tenantId = '00000000-0000-4000-8000-000000000170'
    const orgId = '00000000-0000-4000-8000-000000000270'
    const recId = '00000000-0000-4000-8000-000000000370'

    const { db, transactions } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "custom_field_defs"')) {
        const err = new Error('canceling statement due to statement timeout') as Error & { code: string }
        err.code = '57014'
        throw err
      }
      if (sqlText.toUpperCase().startsWith('ROLLBACK TO SAVEPOINT')) {
        const err = new Error('current transaction is aborted') as Error & { code: string }
        err.code = '25P02'
        throw err
      }
      return []
    })

    await expect(
      db.transaction().execute(async (trx) => {
        await new TokenSearchStrategy(trx).index({
          entityId,
          recordId: recId,
          tenantId,
          organizationId: orgId,
          fields: { cf_tier_code: 'platinum' },
        })
      }),
    ).rejects.toThrow('canceling statement due to statement timeout')

    expect(transactions).toEqual(['begin', 'rollback'])
  })

  it('excludes enabled: false policy-only entities in search() while preserving OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY=true opt-in', async () => {
    registerSearchModuleConfigs([
      {
        entities: [
          { entityId: 'customers:customer_person_profile', enabled: true },
          { entityId: 'customers:customer_entity', enabled: false },
          { entityId: 'customers:customer_interaction', enabled: false },
          { entityId: 'phone_calls:phone_call', enabled: false },
          { entityId: 'documents:document', enabled: false },
        ],
      },
    ])

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [
          { id: 1, name: 'customers:customer_entity' },
          { id: 2, name: 'customers:customer_person_profile' },
          { id: 3, name: 'customers:customer_interaction' },
          { id: 4, name: 'phone_calls:phone_call' },
          { id: 5, name: 'documents:document' },
        ]
      }
      return []
    })
    const strategy = new TokenSearchStrategy(db)

    // 1. Default flag off: all enabled: false entities are excluded when entityTypes is omitted
    await strategy.search('alpha', { tenantId: '00000000-0000-4000-8000-000000000099' })
    const defaultMainQuery = executed.find((q) => q.sql.toLowerCase().includes('not (st.entity_type = any('))
    expect(defaultMainQuery).toBeDefined()
    expect(defaultMainQuery!.parameters).toContainEqual([1, 3, 4, 5])

    // 2. Requesting only policy-only disabled entities short-circuits before querying search_tokens
    executed.length = 0
    const blockedOnlyResults = await strategy.search('alpha', {
      tenantId: '00000000-0000-4000-8000-000000000099',
      entityTypes: ['phone_calls:phone_call', 'documents:document'],
    })
    expect(blockedOnlyResults).toEqual([])
    expect(executed).toEqual([])

    // 3. OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY=true unblocks customers:customer_entity while keeping other disabled entities excluded
    process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY = 'true'
    executed.length = 0
    await strategy.search('alpha', { tenantId: '00000000-0000-4000-8000-000000000099' })
    const optInMainQuery = executed.find((q) => q.sql.toLowerCase().includes('not (st.entity_type = any('))
    expect(optInMainQuery).toBeDefined()
    expect(optInMainQuery!.parameters).toContainEqual([3, 4, 5])
  })

  it('finds decimal-shaped literal document numbers (e.g. 123.456) written by buildCompactSearchTokenRows while suppressing decimal amounts', async () => {
    const entityId = 'sales:sales_order'
    const tenantId = '00000000-0000-4000-8000-000000000188'
    const orgId = '00000000-0000-4000-8000-000000000288'
    const orderId = '00000000-0000-4000-8000-000000000388'

    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId,
            enabled: true,
            fieldPolicy: {
              literalSearchFields: ['order_number'],
            },
          },
        ],
      },
    ])

    const keySet = await resolveSearchTokenWriteKeySet({ tenantId }, {})
    const fieldIds = new Map<string, number>([
      ['order_number', 1],
      ['grand_total_gross_amount', 2],
    ])
    const writtenRows = searchTokensModule.buildCompactSearchTokenRows(
      {
        entityType: entityId,
        recordId: orderId,
        tenantId,
        organizationId: orgId,
        doc: {
          order_number: '123.456',
          grand_total_gross_amount: '987.6500',
        },
        guardCiphertext: false,
        encryptedFields: new Set(),
      },
      keySet,
      7,
      fieldIds,
    )

    expect(writtenRows.length).toBeGreaterThan(0)
    expect(writtenRows.every((row) => row.field === 1)).toBe(true)

    const writtenHashes = new Set(writtenRows.map((row) => row.token_hash))
    const { db } = createCapturingDb((sqlText, parameters) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [{ id: 7, name: entityId }]
      }
      const lowerSql = sqlText.toLowerCase()
      if (lowerSql.includes('count(distinct combined.word_slot)') || lowerSql.includes('bit_or(1::bigint << combined.word_slot)') || lowerSql.includes('as matching_records')) {
        // Every query word slot (and the combined outer ANY filter) passes a hash array parameter.
        // Return the written record only when every candidate hash array intersects the written rows.
        const hashArrays = parameters.filter(
          (param): param is string[] => Array.isArray(param) && param.length > 0 && param.every((v) => typeof v === 'string' && /^-?\d+$/.test(v)),
        )
        const allSlotsMatched = hashArrays.length > 0
          && hashArrays.every((slotHashes) => slotHashes.some((h) => writtenHashes.has(h)))
        if (!allSlotsMatched) return []
        const matchedSlots = sqlText.toLowerCase().includes('0::integer as word_slot')
          ? 1
          : Math.max(1, hashArrays.length - 1)
        return [
          {
            entity_type: entityId,
            entity_id: orderId,
            organization_id: orgId,
            match_count: String(matchedSlots),
          },
        ]
      }
      return []
    })

    const strategy = new TokenSearchStrategy(db)
    const hitResults = await strategy.search('123.456', {
      tenantId,
      organizationId: orgId,
      entityTypes: [entityId],
    })
    expect(hitResults.map((item) => item.recordId)).toEqual([orderId])

    const suppressedAmountResults = await strategy.search('987.6500', {
      tenantId,
      organizationId: orgId,
      entityTypes: [entityId],
    })
    expect(suppressedAmountResults).toEqual([])
  })
})
