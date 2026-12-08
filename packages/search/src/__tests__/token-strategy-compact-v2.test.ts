import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { clearSearchTokenKeyCache, deriveSearchTokenKey, hashSearchToken } from '@open-mercato/shared/lib/search/tokenKey'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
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
    expect(sqlLower).toContain('count(distinct combined.word_slot)')
  })

  it('uses word_slot CASE expression during dual-key rotation so score never exceeds 1.0', async () => {
    const k1 = deriveSearchTokenKey(Buffer.alloc(32, 1), { tenantId: 't-rot' })
    const k2 = deriveSearchTokenKey(Buffer.alloc(32, 2), { tenantId: 't-rot' })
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
    expect(results[0]?.partialMatch).toBe(true)

    const mainQuery = executed.find((q) => q.sql.toLowerCase().includes('count(distinct combined.word_slot)'))
    expect(mainQuery).toBeDefined()
    expect(mainQuery!.sql.toLowerCase()).toContain('case when')
    expect(JSON.stringify(mainQuery!.parameters)).toContain(hashSearchToken('alpha', k1).hash)
    expect(JSON.stringify(mainQuery!.parameters)).toContain(hashSearchToken('alpha', k2).hash)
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
    expect(compactLocks.map((q) => q.parameters[0])).toEqual([
      `om:st:17:${idLow}`,
      `om:st:17:${idHigh}`,
    ])
    const compactDel = compact.executed.find((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))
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
    expect(dual.executed.some((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens"'))).toBe(true)
    const lockQueries = dual.executed.filter((q) => q.sql.includes('pg_advisory_xact_lock'))
    expect(lockQueries.map((q) => q.parameters[0])).toEqual([
      `om:st:17:${idLow}`,
      `om:st:17:${idHigh}`,
    ])
    const shadowDelIdx = dual.executed.findIndex((q) => q.sql.toLowerCase().startsWith('delete from "search_tokens_v2"'))
    const lastLockIdx = dual.executed.indexOf(lockQueries[lockQueries.length - 1]!)
    expect(shadowDelIdx).toBeGreaterThan(lastLockIdx)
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
  })
})
