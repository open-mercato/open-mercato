import fs from 'node:fs'
import path from 'node:path'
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
})
