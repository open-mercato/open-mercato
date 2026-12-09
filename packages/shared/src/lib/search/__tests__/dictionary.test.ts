import {
  clearSearchTokenDictionaryCache,
  ensureSearchTokenEntityTypeId,
  ensureSearchTokenFieldIds,
  lookupSearchTokenEntityTypeId,
  lookupSearchTokenFieldIds,
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
  SearchTokenDictionaryOverflowError,
} from '../dictionary'

function createFakeDictionaryDb(options?: {
  initialEntityTypes?: Record<string, number>
  initialFields?: Record<string, number>
  nextIdStart?: number
  throwRangeOverflow?: boolean
}) {
  const entityTypes = new Map<string, number>(Object.entries(options?.initialEntityTypes ?? {}))
  const fields = new Map<string, number>(Object.entries(options?.initialFields ?? {}))
  let nextId = options?.nextIdStart ?? 1
  const queries: Array<{ op: 'select' | 'insert'; table: string; names?: string[] }> = []

  const mapForTable = (table: string) => (table === 'search_token_entity_types' ? entityTypes : fields)

  const db = {
    selectFrom(table: string) {
      let requestedNames: string[] = []
      const chain = {
        select: () => chain,
        where: (_col: string, _op: string, val: unknown) => {
          requestedNames = Array.isArray(val) ? (val as string[]) : [String(val)]
          return chain
        },
        execute: async () => {
          queries.push({ op: 'select', table })
          const store = mapForTable(table)
          return requestedNames
            .filter((name) => store.has(name))
            .map((name) => ({ id: store.get(name)!, name }))
        },
      }
      return chain
    },
    insertInto(table: string) {
      let values: Array<{ name: string }> = []
      const chain = {
        values: (rows: Array<{ name: string }>) => {
          values = rows
          return chain
        },
        onConflict: () => chain,
        execute: async () => {
          queries.push({ op: 'insert', table, names: values.map((row) => row.name) })
          if (options?.throwRangeOverflow) {
            const err = Object.assign(new Error('smallint out of range'), { code: '22003' })
            throw err
          }
          const store = mapForTable(table)
          for (const row of values) {
            if (!store.has(row.name)) {
              store.set(row.name, nextId++)
            }
          }
          return []
        },
      }
      return chain
    },
  }

  return { db: db as never, queries, entityTypes, fields }
}

describe('search token dictionary cache & upsert', () => {
  beforeEach(() => {
    clearSearchTokenDictionaryCache()
  })

  it('upserts missing entries idempotently and serves subsequent lookups from cache', async () => {
    const { db, queries } = createFakeDictionaryDb()
    const id1 = await ensureSearchTokenEntityTypeId(db, 'customers:customer_entity')
    const id2 = await ensureSearchTokenEntityTypeId(db, 'customers:customer_entity')
    expect(id1).toBe(1)
    expect(id2).toBe(1)
    expect(queries.filter((q) => q.op === 'insert')).toHaveLength(1)

    const lookedUp = await lookupSearchTokenEntityTypeId(db, 'customers:customer_entity')
    expect(lookedUp).toBe(1)
    expect(queries.filter((q) => q.op === 'select')).toHaveLength(2)
  })

  it('returns null / empty map for absent dictionary entries on read-only lookup', async () => {
    const { db, queries } = createFakeDictionaryDb()
    await expect(lookupSearchTokenEntityTypeId(db, 'unknown:entity')).resolves.toBeNull()
    const fieldMap = await lookupSearchTokenFieldIds(db, ['missing_field'])
    expect(fieldMap.size).toBe(0)
    expect(queries.filter((q) => q.op === 'insert')).toHaveLength(0)
  })

  it('shares the bidirectional dictionary cache across isolated module instances via globalThis', async () => {
    const { db } = createFakeDictionaryDb({ initialFields: { display_name: 42 } })
    const map1 = await lookupSearchTokenFieldIds(db, ['display_name'])
    expect(map1.get('display_name')).toBe(42)

    let isolatedHit: number | undefined
    let isolatedClear: (() => void) | undefined
    jest.isolateModules(() => {
      const dict = require('../dictionary') as typeof import('../dictionary')
      isolatedClear = dict.clearSearchTokenDictionaryCache
      // Read from cache without touching DB
      const emptyDb = createFakeDictionaryDb().db
      void dict.lookupSearchTokenFieldIds(emptyDb, ['display_name']).then((res) => {
        isolatedHit = res.get('display_name')
      })
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(isolatedHit).toBe(42)

    isolatedClear!()
    const emptyDb = createFakeDictionaryDb().db
    const afterClear = await lookupSearchTokenFieldIds(emptyDb, ['display_name'])
    expect(afterClear.size).toBe(0)
  })

  it('throws SearchTokenDictionaryOverflowError when dictionary capacity is exceeded (smallint for entity_type, integer for field)', async () => {
    const overflowOnInsert = createFakeDictionaryDb({ throwRangeOverflow: true })
    await expect(ensureSearchTokenEntityTypeId(overflowOnInsert.db, 'mod:overflow')).rejects.toBeInstanceOf(
      SearchTokenDictionaryOverflowError,
    )

    const beyondEntityTypeMax = createFakeDictionaryDb({ nextIdStart: SEARCH_TOKEN_DICTIONARY_MAX_ID + 1 })
    await expect(ensureSearchTokenEntityTypeId(beyondEntityTypeMax.db, 'mod:over_max')).rejects.toBeInstanceOf(
      SearchTokenDictionaryOverflowError,
    )

    // Field dictionary is integer (int4) so IDs above 32,767 are valid and only > 2,147,483,647 overflow.
    const aboveSmallintField = createFakeDictionaryDb({ nextIdStart: SEARCH_TOKEN_DICTIONARY_MAX_ID + 100 })
    const mapAboveSmallint = await ensureSearchTokenFieldIds(aboveSmallintField.db, ['cf:custom_field_33000'])
    expect(mapAboveSmallint.get('cf:custom_field_33000')).toBe(SEARCH_TOKEN_DICTIONARY_MAX_ID + 100)

    const beyondFieldMax = createFakeDictionaryDb({ nextIdStart: SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID + 1 })
    await expect(ensureSearchTokenFieldIds(beyondFieldMax.db, ['over_max_field'])).rejects.toBeInstanceOf(
      SearchTokenDictionaryOverflowError,
    )
  })

  it('allows IDs at warning threshold without failing', async () => {
    const nearEntityCap = createFakeDictionaryDb({ nextIdStart: SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD })
    const entityId = await ensureSearchTokenEntityTypeId(nearEntityCap.db, 'mod:near_cap')
    expect(entityId).toBe(SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD)

    const nearFieldCap = createFakeDictionaryDb({ nextIdStart: SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD })
    const map = await ensureSearchTokenFieldIds(nearFieldCap.db, ['near_cap_field'])
    expect(map.get('near_cap_field')).toBe(SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD)
  })

  it('throws SearchTokenDictionaryOverflowError on PostgreSQL 2200H sequence limit exceeded (including wrapped cause)', async () => {
    const { db } = createFakeDictionaryDb()
    const seqErr = Object.assign(new Error('sequence limit exceeded'), {
      cause: Object.assign(new Error('nextval: reached maximum value of sequence'), { code: '2200H' }),
    })
    const origInsert = db.insertInto.bind(db)
    jest.spyOn(db, 'insertInto').mockImplementation((...args: Parameters<typeof origInsert>) => {
      const builder = origInsert(...args)
      return {
        ...builder,
        values: () => ({
          onConflict: () => ({
            execute: async () => {
              throw seqErr
            },
          }),
        }),
      } as any
    })
    await expect(ensureSearchTokenEntityTypeId(db, 'mod:seq_overflow')).rejects.toBeInstanceOf(
      SearchTokenDictionaryOverflowError,
    )
  })

  it('does not cache uncommitted dictionary IDs when called with a Transaction executor', async () => {
    const txDb = createFakeDictionaryDb()
    Object.defineProperty(txDb.db, 'isTransaction', { value: true, configurable: true })
    const allocated = await ensureSearchTokenFieldIds(txDb.db, ['tx_only_field'])
    expect(allocated.get('tx_only_field')).toBe(1)

    // A rolled-back transaction must never poison the process-global cache for subsequent callers.
    const emptyDb = createFakeDictionaryDb()
    const afterRollback = await lookupSearchTokenFieldIds(emptyDb.db, ['tx_only_field'])
    expect(afterRollback.size).toBe(0)
  })

  it('caches absent field lookups briefly and invalidates immediately when ensure allocates them', async () => {
    const { db, queries } = createFakeDictionaryDb()
    const first = await lookupSearchTokenFieldIds(db, ['unindexed_col'])
    expect(first.size).toBe(0)
    expect(queries.filter((q) => q.op === 'select')).toHaveLength(1)

    // Repeat lookup within TTL avoids redundant DB SELECTs on hot write/read paths.
    const second = await lookupSearchTokenFieldIds(db, ['unindexed_col'])
    expect(second.size).toBe(0)
    expect(queries.filter((q) => q.op === 'select')).toHaveLength(1)

    // Allocating via ensure bypasses the negative cache and populates the positive cache immediately.
    const allocated = await ensureSearchTokenFieldIds(db, ['unindexed_col'])
    expect(allocated.get('unindexed_col')).toBe(1)

    const selectsBeforePositiveHit = queries.filter((q) => q.op === 'select').length
    const third = await lookupSearchTokenFieldIds(db, ['unindexed_col'])
    expect(third.get('unindexed_col')).toBe(1)
    expect(queries.filter((q) => q.op === 'select')).toHaveLength(selectsBeforePositiveHit)
  })

  it('sorts missing dictionary names lexicographically before multi-row INSERT to prevent 40P01 deadlocks', async () => {
    const { db, queries } = createFakeDictionaryDb()
    const map = await ensureSearchTokenFieldIds(db, ['zeta_field', 'alpha_field', 'middle_field', 'alpha_field'])
    expect(map.get('alpha_field')).toBe(1)
    expect(map.get('middle_field')).toBe(2)
    expect(map.get('zeta_field')).toBe(3)

    const insertQueries = queries.filter((q) => q.op === 'insert')
    expect(insertQueries).toHaveLength(1)
    expect(insertQueries[0]?.names).toEqual(['alpha_field', 'middle_field', 'zeta_field'])
  })
})
