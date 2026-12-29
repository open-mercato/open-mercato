import fs from 'node:fs'
import path from 'node:path'
import { sql } from 'kysely'
import {
  POSTGRES_SEARCH_TOKEN_PROVIDER_ID,
  SearchTokenDictionaryOverflowError,
  clearDictionaryCache,
  clearPresenceCache,
  createPostgresSearchTokenProvider,
  invalidateStorageModeCache,
  isSchemaMismatchError,
  postgresSearchTokenProviderSettingsSchema,
  searchTokenProvider,
  setStorageModeForTests,
  type SearchTokenDbExecutor,
  type SearchTokenHostCallbacks,
} from '../index'

function createMockHost(): SearchTokenHostCallbacks {
  return {
    logger: {
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    reportError: jest.fn(),
    resolveReadKeys: jest.fn(async () => []),
    resolveWriteKeySet: jest.fn(async () => {
      throw new Error('unused')
    }),
    hashSearchToken: jest.fn(() => ({ hash: '1', keyVersion: 1 })),
    hashSearchTokenCandidates: jest.fn(() => ({ allHashes: [], hashesByWord: [] })),
    hashLegacyToken: jest.fn(() => 'legacy'),
    resolvePresenceCacheTtlMs: () => 30_000,
    isDebugEnabled: () => false,
    onCompactV2Detected: jest.fn(),
  }
}

describe('@open-mercato/search-token-provider-postgres core', () => {
  beforeEach(() => {
    clearDictionaryCache()
    clearPresenceCache()
    invalidateStorageModeCache()
    setStorageModeForTests(null)
  })

  it('has zero runtime dependencies on @open-mercato/* packages and declares openMercato metadata', () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
    ) as {
      version: string
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
      openMercato?: { searchTokenProvider?: { contractVersion?: number; id?: string; edition?: string } }
    }
    const deps = Object.keys(pkgJson.dependencies ?? {})
    expect(deps).toEqual([])
    expect(pkgJson.peerDependencies?.kysely).toBe('>=0.29.5 <1.0.0')
    expect(pkgJson.peerDependenciesMeta?.kysely?.optional).toBe(true)
    expect(pkgJson.openMercato?.searchTokenProvider).toEqual({
      contractVersion: 1,
      id: POSTGRES_SEARCH_TOKEN_PROVIDER_ID,
      edition: 'oss',
    })
    expect(searchTokenProvider.id).toBe(POSTGRES_SEARCH_TOKEN_PROVIDER_ID)
    expect(searchTokenProvider.contractVersion).toBe(1)
    expect(searchTokenProvider.edition).toBe('oss')
    expect(searchTokenProvider.packageVersion).toBe(pkgJson.version)
  })

  it('validates settings strictly without echoing unknown values', () => {
    expect(postgresSearchTokenProviderSettingsSchema.safeParse(undefined)).toEqual({ success: true, data: {} })
    expect(postgresSearchTokenProviderSettingsSchema.safeParse({})).toEqual({ success: true, data: {} })
    expect(postgresSearchTokenProviderSettingsSchema.safeParse({ extra: 'secret-value' })).toEqual({
      success: false,
      error: { issues: [{ path: ['extra'], code: 'unrecognized_key' }] },
    })
    expect(postgresSearchTokenProviderSettingsSchema.safeParse('bad')).toEqual({
      success: false,
      error: { issues: [{ path: [], code: 'invalid_type' }] },
    })
  })

  it('classifies PostgreSQL schema mismatch errors accurately across storage modes', () => {
    expect(isSchemaMismatchError({ code: '42883' }, 'compact_v2')).toBe(true)
    expect(isSchemaMismatchError({ code: '42703' }, 'legacy_v1')).toBe(true)
    expect(isSchemaMismatchError({ code: '22P02' }, 'legacy_v1_with_shadow')).toBe(true)
    expect(isSchemaMismatchError({ code: '22P02' }, 'compact_v2')).toBe(false)
    expect(isSchemaMismatchError({ code: '42P01' }, 'legacy_v1_with_shadow')).toBe(true)
    expect(isSchemaMismatchError({ code: '42P01' }, 'compact_v2')).toBe(false)
  })

  it('does not cache dictionary entries allocated inside a transactional executor', async () => {
    const host = createMockHost()
    const provider = createPostgresSearchTokenProvider(host)
    let selectCalls = 0
    const makeFakeDb = (isTransaction: boolean) => ({
      isTransaction,
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            execute: async () => {
              selectCalls += 1
              return selectCalls === 1 ? [] : [{ id: 42, name: 'example:tx_entity' }]
            },
          }),
        }),
      }),
      insertInto: () => ({
        values: () => ({
          onConflict: () => ({
            execute: async () => [],
          }),
        }),
      }),
    })

    const txDb = makeFakeDb(true) as unknown as SearchTokenDbExecutor
    const allocatedId = await provider.postgresSupport.ensureEntityTypeId(txDb, 'example:tx_entity')
    expect(allocatedId).toBe(42)

    // Subsequent lookup on a non-tx connection must still hit the DB because tx allocation was not cached
    let secondSelectHit = false
    const poolDb = {
      isTransaction: false,
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            execute: async () => {
              secondSelectHit = true
              return []
            },
          }),
        }),
      }),
    } as unknown as SearchTokenDbExecutor

    const afterRollback = await provider.postgresSupport.lookupEntityTypeId(poolDb, 'example:tx_entity')
    expect(secondSelectHit).toBe(true)
    expect(afterRollback).toBeNull()
  })

  it('throws SearchTokenDictionaryOverflowError on PostgreSQL smallint overflow (22003)', async () => {
    const host = createMockHost()
    const provider = createPostgresSearchTokenProvider(host)
    const overflowDb = {
      isTransaction: false,
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            execute: async () => [],
          }),
        }),
      }),
      insertInto: () => ({
        values: () => ({
          onConflict: () => ({
            execute: async () => {
              throw Object.assign(new Error('smallint out of range'), { code: '22003' })
            },
          }),
        }),
      }),
    } as unknown as SearchTokenDbExecutor

    await expect(provider.postgresSupport.ensureEntityTypeId(overflowDb, 'example:overflow')).rejects.toBeInstanceOf(
      SearchTokenDictionaryOverflowError,
    )
    expect(host.reportError).toHaveBeenCalledTimes(1)
  })

  it('fails closed on explicit empty requestedEntityTypes in searchRankedCandidates across storage modes', async () => {
    const host = createMockHost()
    const provider = createPostgresSearchTokenProvider(host)
    provider.setStorageModeForTests('legacy_v1')
    const failOnQueryDb = {
      selectFrom: () => {
        throw new Error('should not query when requestedEntityTypes is empty')
      },
    } as unknown as SearchTokenDbExecutor

    const results = await provider.searchRankedCandidates(failOnQueryDb, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationIds: ['22222222-2222-4222-8222-222222222222'],
      tokens: ['alpha'],
      legacyHashes: ['hash_alpha'],
      requestedEntityTypes: [],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
      offset: 0,
    })
    expect(results).toEqual([])
  })

  it('fails closed on empty legacyHashes in searchRankedCandidates under legacy storage mode', async () => {
    const host = createMockHost()
    const provider = createPostgresSearchTokenProvider(host)
    provider.setStorageModeForTests('legacy_v1')
    const failOnQueryDb = {
      selectFrom: () => {
        throw new Error('must not query legacy search_tokens with empty legacyHashes')
      },
      getExecutor: () => {
        throw new Error('must not execute legacy union query with empty legacyHashes')
      },
    } as unknown as SearchTokenDbExecutor

    const directResults = await provider.searchRankedCandidates(failOnQueryDb, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationIds: ['22222222-2222-4222-8222-222222222222'],
      tokens: ['alpha'],
      legacyHashes: [],
      excludedEntityTypes: [],
      blockedEntityTypes: [],
      globalEntityTypes: [],
      parentSourceArms: [],
      buildEligibilityPredicate: () => sql<boolean>`true`,
      limit: 10,
      offset: 0,
    })
    expect(directResults).toEqual([])

    const parentArmResults = await provider.searchRankedCandidates(failOnQueryDb, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationIds: ['22222222-2222-4222-8222-222222222222'],
      tokens: ['alpha'],
      legacyHashes: [],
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
      offset: 0,
    })
    expect(parentArmResults).toEqual([])
  })

  it('reuses an explicit input.trx in purgeEntity without opening a nested transaction', async () => {
    const host = createMockHost()
    const provider = createPostgresSearchTokenProvider(host)
    provider.setStorageModeForTests('compact_v2')

    const executedStatements: string[] = []
    const explicitTrx = {
      transaction: () => {
        throw new Error('must not open a nested transaction when input.trx is supplied')
      },
      selectFrom: (table: string) => ({
        select: () => ({
          distinct: () => ({
            where: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: () => ({
                    execute: async () => {
                      executedStatements.push(`select:${table}`)
                      return [{ entity_id: '33333333-3333-4333-8333-333333333333' }]
                    },
                  }),
                }),
              }),
            }),
          }),
          where: () => ({
            execute: async () => [{ id: 1, name: 'customers:customer_entity' }],
          }),
        }),
      }),
      deleteFrom: (table: string) => {
        const chain = {
          where: () => chain,
          execute: async () => {
            executedStatements.push(`delete:${table}`)
            return []
          },
        }
        return chain
      },
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: String(node), parameters: [], query: node }),
        executeQuery: async () => {
          executedStatements.push('lock')
          return { rows: [] }
        },
        withPlugins: () => ({}),
      }),
    } as unknown as SearchTokenDbExecutor

    await provider.purgeEntity(explicitTrx, {
      entityType: 'customers:customer_entity',
      tenantId: '11111111-1111-4111-8111-111111111111',
      trx: explicitTrx,
    })

    expect(executedStatements).toEqual(['select:search_tokens', 'lock', 'delete:search_tokens'])

    // Dictionary lookup inside explicit input.trx (without isTransaction=true) must not populate global cache.
    let poolQueried = false
    const poolDb = {
      isTransaction: false,
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            execute: async () => {
              poolQueried = true
              return []
            },
          }),
        }),
      }),
    } as unknown as SearchTokenDbExecutor
    expect(await provider.postgresSupport.lookupEntityTypeId(poolDb, 'customers:customer_entity')).toBeNull()
    expect(poolQueried).toBe(true)

    // Storage mode probe failure inside explicit input.trx (without isTransaction=true) must rethrow.
    setStorageModeForTests(null)
    invalidateStorageModeCache()
    const failingProbeTrx = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: String(node), parameters: [], query: node }),
        executeQuery: async () => {
          throw new Error('transaction aborted during probe')
        },
        withPlugins: () => ({}),
      }),
    } as unknown as SearchTokenDbExecutor
    await expect(
      provider.purgeEntity(failingProbeTrx, {
        entityType: 'customers:customer_entity',
        tenantId: '11111111-1111-4111-8111-111111111111',
        trx: failingProbeTrx,
      }),
    ).rejects.toThrow('transaction aborted during probe')
  })
})
