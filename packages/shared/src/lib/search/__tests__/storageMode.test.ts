import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import {
  detectSearchTokenStorageMode,
  invalidateAllSearchTokenSchemaCaches,
  invalidateSearchTokenStorageModeCache,
  isSearchTokenSchemaMismatchError,
  LEGACY_SHADOW_STORAGE_MODE_TTL_MS,
  setSearchTokenStorageModeForTests,
  withSearchTokenStorageModeRetry,
} from '../storageMode'

function createProbeDb(
  responder: () => Array<{ token_hash_type: string | null; has_shadow: boolean }>,
  options?: { isTransaction?: boolean },
) {
  let probeCount = 0
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async () => {
    probeCount += 1
    return { rows: responder() }
  })
  if (options?.isTransaction) {
    Object.defineProperty(db, 'isTransaction', { value: true })
  }
  return { db, getProbeCount: () => probeCount }
}

describe('search token storageMode detection and live-swap retry', () => {
  beforeEach(() => {
    setSearchTokenStorageModeForTests(null)
    invalidateAllSearchTokenSchemaCaches()
  })

  afterEach(() => {
    setSearchTokenStorageModeForTests(null)
    invalidateAllSearchTokenSchemaCaches()
    jest.restoreAllMocks()
  })

  it('detects compact_v2, legacy_v1_with_shadow, and legacy_v1 accurately', async () => {
    const compact = createProbeDb(() => [{ token_hash_type: 'bigint', has_shadow: false }])
    await expect(detectSearchTokenStorageMode(compact.db)).resolves.toBe('compact_v2')
    // compact_v2 is cached indefinitely until invalidated
    await expect(detectSearchTokenStorageMode(compact.db)).resolves.toBe('compact_v2')
    expect(compact.getProbeCount()).toBe(1)

    invalidateSearchTokenStorageModeCache()
    const shadow = createProbeDb(() => [{ token_hash_type: 'text', has_shadow: true }])
    await expect(detectSearchTokenStorageMode(shadow.db)).resolves.toBe('legacy_v1_with_shadow')

    invalidateSearchTokenStorageModeCache()
    const legacy = createProbeDb(() => [{ token_hash_type: 'text', has_shadow: false }])
    await expect(detectSearchTokenStorageMode(legacy.db)).resolves.toBe('legacy_v1')
  })

  it('expires legacy_v1_with_shadow cache after 5s TTL so processes auto-flip after swap', async () => {
    let swapped = false
    const { db, getProbeCount } = createProbeDb(() =>
      swapped
        ? [{ token_hash_type: 'bigint', has_shadow: false }]
        : [{ token_hash_type: 'text', has_shadow: true }],
    )
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
    await expect(detectSearchTokenStorageMode(db)).resolves.toBe('legacy_v1_with_shadow')
    expect(getProbeCount()).toBe(1)

    swapped = true
    nowSpy.mockReturnValue(1_000_000 + LEGACY_SHADOW_STORAGE_MODE_TTL_MS - 1)
    await expect(detectSearchTokenStorageMode(db)).resolves.toBe('legacy_v1_with_shadow')
    expect(getProbeCount()).toBe(1)

    nowSpy.mockReturnValue(1_000_000 + LEGACY_SHADOW_STORAGE_MODE_TTL_MS + 1)
    await expect(detectSearchTokenStorageMode(db)).resolves.toBe('compact_v2')
    expect(getProbeCount()).toBe(2)
  })

  it('identifies PostgreSQL schema-mismatch error codes (42883, 42703) and gates 22P02 on non-compact_v2 mode', () => {
    expect(isSearchTokenSchemaMismatchError({ code: '42883' })).toBe(true)
    expect(isSearchTokenSchemaMismatchError({ cause: { code: '42703' } })).toBe(true)
    expect(isSearchTokenSchemaMismatchError({ code: '22P02' })).toBe(true)
    expect(isSearchTokenSchemaMismatchError({ code: '22P02' }, 'legacy_v1')).toBe(true)
    expect(isSearchTokenSchemaMismatchError({ code: '22P02' }, 'legacy_v1_with_shadow')).toBe(true)
    expect(isSearchTokenSchemaMismatchError({ code: '22P02' }, 'compact_v2')).toBe(false)
    expect(isSearchTokenSchemaMismatchError({ code: '23505' })).toBe(false)
    expect(isSearchTokenSchemaMismatchError(new Error('other'))).toBe(false)
  })

  it('retries once outside a transaction when schema flips mid-request, and does NOT retry inside a transaction', async () => {
    let swapped = false
    const outsideTx = createProbeDb(() =>
      swapped
        ? [{ token_hash_type: 'bigint', has_shadow: false }]
        : [{ token_hash_type: 'text', has_shadow: true }],
    )
    const seenModes: string[] = []
    const res = await withSearchTokenStorageModeRetry(outsideTx.db, async (mode) => {
      seenModes.push(mode)
      if (mode === 'legacy_v1_with_shadow') {
        swapped = true
        throw Object.assign(new Error('operator does not exist: bigint = text'), { code: '42883' })
      }
      return 'ok-after-flip'
    })
    expect(res).toBe('ok-after-flip')
    expect(seenModes).toEqual(['legacy_v1_with_shadow', 'compact_v2'])

    invalidateAllSearchTokenSchemaCaches()
    const insideTx = createProbeDb(() => [{ token_hash_type: 'text', has_shadow: true }], { isTransaction: true })
    let txAttempts = 0
    await expect(
      withSearchTokenStorageModeRetry(insideTx.db, async () => {
        txAttempts += 1
        throw Object.assign(new Error('operator does not exist: bigint = text'), { code: '42883' })
      }),
    ).rejects.toThrow('operator does not exist')
    expect(txAttempts).toBe(1)
  })

  it('retries 42P01 (undefined_table) when cached mode is legacy_v1_with_shadow, and does not retry 42P01 in compact_v2', async () => {
    let swapped = false
    const shadowSwapDb = createProbeDb(() =>
      swapped
        ? [{ token_hash_type: 'bigint', has_shadow: false }]
        : [{ token_hash_type: 'text', has_shadow: true }],
    )
    const seenModes: string[] = []
    const res = await withSearchTokenStorageModeRetry(shadowSwapDb.db, async (mode) => {
      seenModes.push(mode)
      if (mode === 'legacy_v1_with_shadow') {
        swapped = true
        throw Object.assign(new Error('relation "search_tokens_v2" does not exist'), { code: '42P01' })
      }
      return 'recovered-after-swap'
    })
    expect(res).toBe('recovered-after-swap')
    expect(seenModes).toEqual(['legacy_v1_with_shadow', 'compact_v2'])

    invalidateAllSearchTokenSchemaCaches()
    const compactDb = createProbeDb(() => [{ token_hash_type: 'bigint', has_shadow: false }])
    let compactAttempts = 0
    await expect(
      withSearchTokenStorageModeRetry(compactDb.db, async () => {
        compactAttempts += 1
        throw Object.assign(new Error('relation "other_table" does not exist'), { code: '42P01' })
      }),
    ).rejects.toThrow('other_table')
    expect(compactAttempts).toBe(1)
  })

  it('does not retry when re-detected mode equals the cached mode and does not retry 22P02 in compact_v2', async () => {
    const compactDb = createProbeDb(() => [{ token_hash_type: 'bigint', has_shadow: false }])
    let sameModeAttempts = 0
    await expect(
      withSearchTokenStorageModeRetry(compactDb.db, async () => {
        sameModeAttempts += 1
        throw Object.assign(new Error('operator does not exist: text = integer'), { code: '42883' })
      }),
    ).rejects.toThrow('operator does not exist')
    expect(sameModeAttempts).toBe(1)
    expect(compactDb.getProbeCount()).toBe(2)

    invalidateAllSearchTokenSchemaCaches()
    const compact22p02Db = createProbeDb(() => [{ token_hash_type: 'bigint', has_shadow: false }])
    let invalidInputAttempts = 0
    await expect(
      withSearchTokenStorageModeRetry(compact22p02Db.db, async () => {
        invalidInputAttempts += 1
        throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' })
      }),
    ).rejects.toThrow('invalid input syntax for type uuid')
    expect(invalidInputAttempts).toBe(1)
    expect(compact22p02Db.getProbeCount()).toBe(1)
  })

  it('includes partitioned tables (relkind r and p) in storage mode probe SQL and rethrows probe errors inside transactions', async () => {
    const executedSql: string[] = []
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (compiled) => {
      executedSql.push(compiled.sql)
      return { rows: [{ token_hash_type: 'bigint', has_shadow: false }] }
    })

    await expect(detectSearchTokenStorageMode(db)).resolves.toBe('compact_v2')
    expect(executedSql).toHaveLength(1)
    expect(executedSql[0].match(/c\.relkind in \('r', 'p'\)/g)).toHaveLength(2)

    invalidateAllSearchTokenSchemaCaches()
    const failingTx = createProbeDb(() => {
      throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' })
    }, { isTransaction: true })
    await expect(detectSearchTokenStorageMode(failingTx.db)).rejects.toThrow('current transaction is aborted')

    invalidateAllSearchTokenSchemaCaches()
    const failingNonTx = createProbeDb(() => {
      throw new Error('transient probe failure')
    })
    await expect(detectSearchTokenStorageMode(failingNonTx.db)).resolves.toBe('compact_v2')
  })
})
