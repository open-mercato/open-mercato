import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import {
  clearDictionaryCache,
  clearPresenceCache,
  createPostgresSearchTokenProvider,
  invalidateStorageModeCache,
  setStorageModeForTests,
  type SearchTokenHostCallbacks,
  type SearchTokenKeyMaterial,
} from '../index'

const BITMASK_MATCH_COUNT_SQL = 'coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0)'
const COUNT_DISTINCT_WORD_SLOT_SQL = 'count(distinct combined.word_slot)'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_A = '33333333-3333-4333-8333-333333333331'
const RECORD_B = '33333333-3333-4333-8333-333333333332'
const RECORD_C = '33333333-3333-4333-8333-333333333333'

const TENANT_KEY: SearchTokenKeyMaterial = {
  key: Buffer.alloc(32, 1),
  keyVersion: 1,
  scope: 'tenant',
  domain: 'plaintext',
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

function createMockHost(): SearchTokenHostCallbacks {
  return {
    logger: {
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    reportError: jest.fn(),
    resolveReadKeys: jest.fn(async () => [TENANT_KEY]),
    resolveWriteKeySet: jest.fn(async () => {
      throw new Error('unused')
    }),
    hashSearchToken: jest.fn((token, km) => ({
      hash: `${km.keyVersion}00${token.length}`,
      keyVersion: km.keyVersion,
    })),
    hashSearchTokenCandidates: jest.fn((tokens, keys) => {
      const hashesByWord = tokens.map((_token, wordIdx) =>
        keys.map((key) => String((key.keyVersion * 1000) + wordIdx + 1)),
      )
      const allHashes = Array.from(new Set(hashesByWord.flat()))
      return { allHashes, hashesByWord }
    }),
    hashLegacyToken: jest.fn((token) => `legacy_${token}`),
  }
}

function makeTokens(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `tok${String(idx).padStart(2, '0')}`)
}

describe('PostgresSearchTokenProvider searchRankedCandidates', () => {
  beforeEach(() => {
    clearDictionaryCache()
    clearPresenceCache()
    invalidateStorageModeCache()
    setStorageModeForTests(null)
  })

  it('uses bit_or/bit_count bitmask in SELECT and ORDER BY for 2-token compact_v2 queries', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')

    const { db, executed } = createCapturingDb((sqlText) => {
      if (sqlText.includes('from "search_token_entity_types"')) {
        return [{ id: 1, name: 'sales:sales_order' }]
      }
      return [
        {
          entity_type: 'sales:sales_order',
          entity_id: RECORD_A,
          organization_id: ORG_ID,
          match_count: '2',
        },
      ]
    })

    const results = await provider.searchRankedCandidates(db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens: ['alpha', 'beta'],
      legacyHashes: ['legacy_alpha', 'legacy_beta'],
      requestedEntityTypes: ['sales:sales_order'],
      excludedEntityTypes: [],
      blockedEntityTypes: ['internal:secret'],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: (p) => sql<boolean>`${sql.ref(p.entityTypeRef)} is not null`,
      buildIndexDocPredicate: (p) => sql<boolean>`${sql.ref(p.recordIdRef)} is not null`,
      buildAccessPredicate: (p) => sql<boolean>`${sql.ref(p.tenantIdRef)} is not null`,
      limit: 20,
      offset: 5,
    })

    expect(results).toEqual([
      {
        entityType: 'sales:sales_order',
        recordId: RECORD_A,
        organizationId: ORG_ID,
        matchCount: 2,
      },
    ])

    const rankedQuery = executed.find((q) => q.sql.toLowerCase().includes('from ('))
    expect(rankedQuery).toBeDefined()
    const sqlLower = rankedQuery!.sql.toLowerCase()
    expect(sqlLower).toContain(`${BITMASK_MATCH_COUNT_SQL} as match_count`)
    expect(sqlLower).toContain(
      `order by ${BITMASK_MATCH_COUNT_SQL} desc, combined.entity_type, combined.entity_id, combined.organization_id`,
    )
    expect(sqlLower).toContain('group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id')
    expect(sqlLower).toContain('limit $')
    expect(sqlLower).toContain('offset $')
    expect(sqlLower).not.toContain(COUNT_DISTINCT_WORD_SLOT_SQL)
  })

  it('uses bit_or/bit_count bitmask at the 62-token boundary (word slots 0..61)', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')

    const { db, executed } = createCapturingDb(() => [])
    const tokens = makeTokens(62)

    await provider.searchRankedCandidates(db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens,
      legacyHashes: tokens.map((token) => `legacy_${token}`),
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
    })

    const rankedQuery = executed.find((q) => q.sql.toLowerCase().includes('from ('))
    expect(rankedQuery).toBeDefined()
    const sqlLower = rankedQuery!.sql.toLowerCase()
    expect(sqlLower).toContain(`${BITMASK_MATCH_COUNT_SQL} as match_count`)
    expect(sqlLower).toContain(
      `order by ${BITMASK_MATCH_COUNT_SQL} desc, combined.entity_type, combined.entity_id, combined.organization_id`,
    )
    expect(sqlLower).not.toContain(COUNT_DISTINCT_WORD_SLOT_SQL)
    expect(sqlLower).toContain('then $')
    expect(rankedQuery!.parameters).toContain(61)
    expect(rankedQuery!.parameters).not.toContain(62)
  })

  it('falls back to count(distinct combined.word_slot) for 63-token compact_v2 queries', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')

    const { db, executed } = createCapturingDb(() => [])
    const tokens = makeTokens(63)

    await provider.searchRankedCandidates(db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens,
      legacyHashes: tokens.map((token) => `legacy_${token}`),
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
    })

    const rankedQuery = executed.find((q) => q.sql.toLowerCase().includes('from ('))
    expect(rankedQuery).toBeDefined()
    const sqlLower = rankedQuery!.sql.toLowerCase()
    expect(sqlLower).toContain(`${COUNT_DISTINCT_WORD_SLOT_SQL} as match_count`)
    expect(sqlLower).toContain(
      `order by ${COUNT_DISTINCT_WORD_SLOT_SQL} desc, combined.entity_type, combined.entity_id, combined.organization_id`,
    )
    expect(sqlLower).not.toContain('bit_or(')
    expect(sqlLower).not.toContain('bit_count(')
    expect(rankedQuery!.parameters).toContain(62)
  })

  it('keeps the single-token fast path (selectSingleTokenMatches) unchanged in compact_v2', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')

    const { db, executed } = createCapturingDb(() => [
      {
        entity_type: 'sales:sales_order',
        entity_id: RECORD_A,
        organization_id: ORG_ID,
        match_count: '1',
      },
    ])

    const results = await provider.searchRankedCandidates(db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens: ['alpha'],
      legacyHashes: ['legacy_alpha'],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
      offset: 0,
    })

    expect(results).toEqual([
      {
        entityType: 'sales:sales_order',
        recordId: RECORD_A,
        organizationId: ORG_ID,
        matchCount: 1,
      },
    ])

    const singleQuery = executed.find((q) => q.sql.toLowerCase().includes('as matching_records'))
    expect(singleQuery).toBeDefined()
    const sqlLower = singleQuery!.sql.toLowerCase()
    expect(sqlLower).toContain('1::bigint as match_count')
    expect(sqlLower).toMatch(/offset 0\s*\) as matching_records/)
    expect(sqlLower).not.toContain('bit_or(')
    expect(sqlLower).not.toContain('bit_count(')
    expect(sqlLower).not.toContain('count(distinct')
  })

  it('keeps legacy_v1 mode unchanged for direct and parent-arm multi-token queries', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('legacy_v1')

    const directCapture = createCapturingDb(() => [])
    await provider.searchRankedCandidates(directCapture.db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens: ['alpha', 'beta'],
      legacyHashes: ['legacy_alpha', 'legacy_beta'],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
    })

    expect(directCapture.executed).toHaveLength(1)
    const directSql = directCapture.executed[0]!.sql.toLowerCase()
    expect(directSql).toContain('count(distinct token_hash) as "match_count"')
    expect(directSql).toContain('order by count(distinct token_hash) desc')
    expect(directSql).not.toContain('bit_or(')
    expect(directSql).not.toContain('bit_count(')

    const parentCapture = createCapturingDb(() => [])
    await provider.searchRankedCandidates(parentCapture.db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens: ['alpha', 'beta'],
      legacyHashes: ['legacy_alpha', 'legacy_beta'],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [
        {
          profileEntityId: 'customers:customer_person_profile',
          parentEntityId: 'customers:customer_entity',
          joinTable: 'customer_people',
          profileIdColumn: 'id',
          parentIdColumn: 'entity_id',
        },
      ],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
    })

    expect(parentCapture.executed).toHaveLength(1)
    const parentSql = parentCapture.executed[0]!.sql.toLowerCase()
    expect(parentSql).toContain('count(distinct combined.token_hash) as match_count')
    expect(parentSql).toContain('order by count(distinct combined.token_hash) desc')
    expect(parentSql).not.toContain('bit_or(')
    expect(parentSql).not.toContain('bit_count(')
  })

  it('parses matchCount identically from string, number, and bigint return values', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')

    const { db } = createCapturingDb(() => [
      {
        entity_type: 'sales:sales_order',
        entity_id: RECORD_A,
        organization_id: ORG_ID,
        match_count: 3n,
      },
      {
        entity_type: 'sales:sales_order',
        entity_id: RECORD_B,
        organization_id: ORG_ID,
        match_count: '2',
      },
      {
        entity_type: 'sales:sales_order',
        entity_id: RECORD_C,
        organization_id: null,
        match_count: 1,
      },
    ])

    const results = await provider.searchRankedCandidates(db, {
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      tokens: ['alpha', 'beta', 'gamma'],
      legacyHashes: ['legacy_alpha', 'legacy_beta', 'legacy_gamma'],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
    })

    expect(results).toEqual([
      {
        entityType: 'sales:sales_order',
        recordId: RECORD_A,
        organizationId: ORG_ID,
        matchCount: 3,
      },
      {
        entityType: 'sales:sales_order',
        recordId: RECORD_B,
        organizationId: ORG_ID,
        matchCount: 2,
      },
      {
        entityType: 'sales:sales_order',
        recordId: RECORD_C,
        organizationId: null,
        matchCount: 1,
      },
    ])
    for (const candidate of results) {
      expect(typeof candidate.matchCount).toBe('number')
    }
  })
})
