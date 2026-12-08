import type { Kysely } from 'kysely'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { clearSearchTokenDictionaryCache, lookupSearchTokenFieldIds } from '@open-mercato/shared/lib/search/dictionary'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { deleteSearchTokensForRecord, replaceSearchTokensForRecord } from '../lib/search-tokens'

type StoredRow = {
  id: number
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  field: string
  token_hash: string
  token: string | null
}

type RawBuilderLike = { toOperationNode: () => { sqlFragments: string[]; parameters: Array<{ value?: unknown }> } }
type Matcher = (row: StoredRow) => boolean

const columnOf = (row: StoredRow, column: string): unknown => (row as unknown as Record<string, unknown>)[column]

/**
 * In-memory stand-in for `search_tokens`, sibling to the one in
 * `search-tokens-unchanged-skip.test.ts` (the batch path) but taught the two shapes the per-record
 * path uses and that one does not: an ungrouped `count(*)` probe, and a delete narrowed by an
 * expression-builder OR over `(entity_id, field)` pairs.
 *
 * Rows carry a synthetic `id` so a test can tell "left alone" from "deleted and re-inserted with
 * identical content" — the only assertion that proves the skip, since a delete-then-reinsert leaves
 * the row count identical and every id different.
 */
function createSearchTokenStore() {
  setSearchTokenStorageModeForTests('legacy_v1')
  const rows: StoredRow[] = []
  const reads: Array<{ kind: 'count' | 'rows'; rowCount: number; via: string }> = []
  let nextId = 1
  let transactionCount = 0

  const assertTable = (table: unknown) => {
    if (String(table) !== 'search_tokens') throw new Error(`[internal] unexpected table: ${String(table)}`)
  }

  const expressionBuilder = () => {
    const eb: any = (column: string, operator: string, value: unknown): Matcher => {
      if (operator !== '=') throw new Error(`[internal] unsupported eb operator: ${operator}`)
      return (row) => String(columnOf(row, column)) === String(value)
    }
    eb.and = (matchers: Matcher[]): Matcher => (row) => matchers.every((matches) => matches(row))
    eb.or = (matchers: Matcher[]): Matcher => (row) => matchers.some((matches) => matches(row))
    return eb
  }

  const buildPredicate = (args: unknown[]): Matcher => {
    if (args.length === 1) {
      const arg = args[0]
      if (typeof arg === 'function') return (arg as (eb: unknown) => Matcher)(expressionBuilder())
      const node = (arg as RawBuilderLike).toOperationNode()
      const column = String(node.sqlFragments[0]).trim().split(/\s+/)[0]
      const expected = node.parameters[0]?.value ?? null
      return (row) => (columnOf(row, column) ?? null) === expected
    }
    const [column, operator, value] = args as [string, string, unknown]
    if (operator === '=') return (row) => String(columnOf(row, column)) === String(value)
    if (operator === 'in') {
      const allowed = new Set((value as unknown[]).map(String))
      return (row) => allowed.has(String(columnOf(row, column)))
    }
    throw new Error(`[internal] unsupported where operator: ${operator}`)
  }

  const selectChain = (via: string) => (table: unknown) => {
    assertTable(table)
    const predicates: Matcher[] = []
    let columns: string[] | null = null
    let limit: number | null = null
    const chain: any = {
      // A column list means the content read; anything else is the `count(*)` aggregate builder,
      // which carries no column name to parse.
      select: (selection: unknown) => {
        columns = Array.isArray(selection) ? selection.filter((col) => typeof col === 'string').map(String) : null
        return chain
      },
      where: (...args: unknown[]) => {
        predicates.push(buildPredicate(args))
        return chain
      },
      limit: (count: number) => {
        limit = count
        return chain
      },
      execute: async () => {
        const matched = rows.filter((row) => predicates.every((matches) => matches(row)))
        if (!columns) {
          reads.push({ kind: 'count', rowCount: 1, via })
          return [{ token_count: String(matched.length) }]
        }
        const limited = limit === null ? matched : matched.slice(0, limit)
        reads.push({ kind: 'rows', rowCount: limited.length, via })
        return limited.map((row) => Object.fromEntries(columns!.map((column) => [column, columnOf(row, column)])))
      },
    }
    return chain
  }

  const deleteChain = (table: unknown) => {
    assertTable(table)
    const predicates: Matcher[] = []
    const chain: any = {
      where: (...args: unknown[]) => {
        predicates.push(buildPredicate(args))
        return chain
      },
      execute: async () => {
        const kept = rows.filter((row) => !predicates.every((matches) => matches(row)))
        rows.length = 0
        rows.push(...kept)
        return []
      },
    }
    return chain
  }

  const insertChain = (table: unknown) => {
    assertTable(table)
    const chain: any = {
      values: (values: any[]) => {
        for (const value of values) {
          rows.push({
            id: nextId++,
            entity_type: String(value.entity_type),
            entity_id: String(value.entity_id),
            organization_id: value.organization_id ?? null,
            tenant_id: value.tenant_id ?? null,
            field: String(value.field),
            token_hash: String(value.token_hash),
            token: value.token ?? null,
          })
        }
        return chain
      },
      execute: async () => [],
    }
    return chain
  }

  const makeExecutor = (via: string) => ({
    selectFrom: selectChain(via),
    deleteFrom: deleteChain,
    insertInto: insertChain,
  })

  const callerTransaction = makeExecutor('caller-trx')

  const db = {
    ...makeExecutor('db'),
    transaction: () => ({
      execute: async (callback: (trx: unknown) => Promise<void>) => {
        transactionCount += 1
        return callback(makeExecutor('own-trx'))
      },
    }),
  } as unknown as Kysely<any>

  return {
    db,
    callerTransaction,
    rows,
    get transactionCount() {
      return transactionCount
    },
    get reads() {
      return reads
    },
    rowIds: (field?: string) =>
      rows
        .filter((row) => field === undefined || row.field === field)
        .map((row) => row.id)
        .sort((a, b) => a - b),
    fields: () => Array.from(new Set(rows.map((row) => row.field))).sort(),
    insertRaw: (row: Omit<StoredRow, 'id'>) => {
      rows.push({ ...row, id: nextId++ })
    },
    duplicateAll: () => {
      for (const row of [...rows]) rows.push({ ...row, id: nextId++ })
    },
  }
}

const ENTITY_TYPE = 'sales:sales_order'
const SCOPE = { organizationId: 'org-1', tenantId: 'tenant-1' }

const params = (doc: Record<string, unknown> | null) => ({
  entityType: ENTITY_TYPE,
  recordId: 'order-1',
  organizationId: SCOPE.organizationId,
  tenantId: SCOPE.tenantId,
  doc,
})

const storedRow = (field: string, tokenHash: string): Omit<StoredRow, 'id'> => ({
  entity_type: ENTITY_TYPE,
  entity_id: 'order-1',
  organization_id: SCOPE.organizationId,
  tenant_id: SCOPE.tenantId,
  field,
  token_hash: tokenHash,
  token: null,
})

const hashOf = (word: string): string => tokenizeText(word, resolveSearchConfig()).hashes[0]

describe('replaceSearchTokensForRecord — skips records whose tokens have not changed', () => {
  const previousEnv = {
    enabled: process.env.OM_SEARCH_ENABLED,
    partials: process.env.OM_SEARCH_ENABLE_PARTIAL,
    rawTokens: process.env.OM_SEARCH_STORE_RAW_TOKENS,
  }

  beforeAll(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    // Partials off keeps the token set small and the expected hashes predictable; the skip logic is
    // independent of how many tokens a field yields.
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'false'
  })

  afterEach(() => {
    if (previousEnv.rawTokens === undefined) delete process.env.OM_SEARCH_STORE_RAW_TOKENS
    else process.env.OM_SEARCH_STORE_RAW_TOKENS = previousEnv.rawTokens
  })

  afterAll(() => {
    if (previousEnv.enabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = previousEnv.enabled
    if (previousEnv.partials === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
    else process.env.OM_SEARCH_ENABLE_PARTIAL = previousEnv.partials
  })

  it('leaves an unchanged record untouched instead of deleting and re-inserting its rows', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    // Vacuity guard: with search disabled the function returns early and every assertion below
    // would hold for the wrong reason.
    expect(store.rows.length).toBeGreaterThan(0)
    const idsBefore = store.rowIds()

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))

    expect(store.rowIds()).toEqual(idsBefore)
    expect(store.transactionCount).toBe(1)
    // Whatever the table holds, the rows pulled into memory stay bounded by what was just built.
    expect(store.reads.filter((read) => read.kind === 'rows').every((read) => read.rowCount <= idsBefore.length)).toBe(true)
  })

  it('still rewrites a changed record, and the new value is searchable afterwards', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    const idsBefore = new Set(store.rowIds())
    expect(idsBefore.size).toBeGreaterThan(0)

    await replaceSearchTokensForRecord(store.db, params({ title: 'beta widget' }))

    expect(store.rowIds().some((id) => idsBefore.has(id))).toBe(false)
    expect(store.rows.some((row) => row.token_hash === hashOf('beta'))).toBe(true)
    expect(store.rows.some((row) => row.token_hash === hashOf('alpha'))).toBe(false)
    expect(store.transactionCount).toBe(2)
  })

  it('compares only the fields this document writes, so a row under another field does not defeat the skip', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget', 'cf:priority': 'high' }))
    const idsBefore = store.rowIds()
    expect(idsBefore.length).toBeGreaterThan(0)
    // The shape a deployment carries after the aliased-key double write: the same tokens under a
    // field name no writer will ever produce again. It sits outside this document's field set, so
    // a wider comparison would report a difference on every write and the skip would never fire.
    store.insertRaw(storedRow('cf_priority', hashOf('high')))

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget', 'cf:priority': 'high' }))

    expect(store.rowIds('cf_priority').length).toBe(1)
    expect(store.rowIds().filter((id) => idsBefore.includes(id))).toEqual(idsBefore)
    expect(store.transactionCount).toBe(1)
  })

  it('rewrites a record whose stored rows contain a token the document no longer produces', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    const seededCount = store.rows.length
    expect(seededCount).toBeGreaterThan(0)
    store.insertRaw(storedRow('title', 'stale-hash'))

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))

    expect(store.rows.some((row) => row.token_hash === 'stale-hash')).toBe(false)
    expect(store.rows.length).toBe(seededCount)
  })

  it('collapses duplicated stored rows instead of reading them as already correct', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    const seededCount = store.rows.length
    expect(seededCount).toBeGreaterThan(0)
    store.duplicateAll()
    expect(store.rows.length).toBe(seededCount * 2)

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))

    expect(store.rows.length).toBe(seededCount)
  })

  it('settles a runaway stored set on the count probe alone, without reading the surplus rows', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    const builtCount = store.rows.length
    expect(builtCount).toBeGreaterThan(0)
    for (let index = 0; index < 200; index += 1) {
      store.insertRaw(storedRow('title', `stale-${index}`))
    }
    const readsBefore = store.reads.length

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))

    expect(store.rows.length).toBe(builtCount)
    expect(store.rows.some((row) => row.token_hash.startsWith('stale-'))).toBe(false)
    expect(store.reads.slice(readsBefore).map((read) => read.kind)).toEqual(['count'])
  })

  it('skips an unchanged record when raw tokens are stored, so a stored NULL is not the only case covered', async () => {
    process.env.OM_SEARCH_STORE_RAW_TOKENS = 'true'
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    expect(store.rows.length).toBeGreaterThan(0)
    expect(store.rows.every((row) => row.token !== null)).toBe(true)
    const idsBefore = store.rowIds()

    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))

    expect(store.rowIds()).toEqual(idsBefore)
    expect(store.transactionCount).toBe(1)
  })

  it('deletes the stored rows of a record that no longer produces tokens, and skips once they are gone', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    expect(store.rows.length).toBeGreaterThan(0)

    await replaceSearchTokensForRecord(store.db, params({ title: '' }))
    expect(store.rows).toEqual([])

    await replaceSearchTokensForRecord(store.db, params({ title: '' }))
    expect(store.transactionCount).toBe(2)
  })

  it('opens no transaction for a record with no document and no stored rows', async () => {
    const store = createSearchTokenStore()

    await replaceSearchTokensForRecord(store.db, params(null))

    expect(store.transactionCount).toBe(0)
  })

  it('reads through the caller transaction, so its own uncommitted writes are visible', async () => {
    const store = createSearchTokenStore()
    await replaceSearchTokensForRecord(store.db, params({ title: 'alpha widget' }))
    expect(store.rows.length).toBeGreaterThan(0)
    const readsBefore = store.reads.length

    // A caller-supplied executor is the write context. Reading on a separate connection could
    // report rows a pending delete in that transaction has already removed, and talk this call out
    // of re-inserting them.
    await replaceSearchTokensForRecord(store.db, params({ title: 'beta widget' }), {
      trx: store.callerTransaction as never,
    })

    const readsDuringCall = store.reads.slice(readsBefore)
    expect(readsDuringCall.length).toBeGreaterThan(0)
    expect(readsDuringCall.every((read) => read.via === 'caller-trx')).toBe(true)
    // The caller owns the transaction, so this path must not open one of its own.
    expect(store.transactionCount).toBe(1)
    expect(store.rows.some((row) => row.token_hash === hashOf('beta'))).toBe(true)
  })
})

describe('compact_v2 dictionary query elimination and caller-trx pool isolation', () => {
  const previousEnv = {
    enabled: process.env.OM_SEARCH_ENABLED,
    partials: process.env.OM_SEARCH_ENABLE_PARTIAL,
    instanceKey: process.env.OM_SEARCH_TOKEN_INSTANCE_KEY,
  }
  const RECORD_UUID = '33333333-3333-4333-8333-333333333333'
  const TENANT_UUID = '11111111-1111-4111-8111-111111111111'
  const ORG_UUID = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'false'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    clearSearchTokenDictionaryCache()
    setSearchTokenStorageModeForTests('compact_v2')
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
    clearSearchTokenDictionaryCache()
    if (previousEnv.enabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = previousEnv.enabled
    if (previousEnv.partials === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
    else process.env.OM_SEARCH_ENABLE_PARTIAL = previousEnv.partials
    if (previousEnv.instanceKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = previousEnv.instanceKey
  })

  function createCompactStore() {
    const entityTypes = new Map<string, number>()
    const fields = new Map<string, number>()
    let nextEntityTypeId = 1
    let nextFieldId = 1
    const tokenRows: Array<Record<string, unknown>> = []
    const fieldLookups: Array<{ via: string; names: string[] }> = []
    const entityTypeQueries: Array<{ via: string; op: string }> = []
    const deleteCalls: Array<{ table: string; via: string; wheres: Array<[string, string, unknown]> }> = []
    const tokenReads: Array<{ table: string; via: string; kind: 'count' | 'rows'; limit: number | null; rowCount: number }> = []

    const matchWhere = (row: Record<string, unknown>, [col, op, val]: [string, string, unknown]): boolean => {
      if (op === 'is') return (row[col] ?? null) === val
      if (op === '=') return String(row[col]) === String(val)
      if (op === 'in') return (val as unknown[]).map(String).includes(String(row[col]))
      if (op === 'not in') return !(val as unknown[]).map(String).includes(String(row[col]))
      return true
    }

    const makeExecutor = (via: string, isTransaction: boolean) => {
      const exec: any = {
        isTransaction,
        getExecutor: () => ({
          transformQuery: (node: unknown) => node,
          compileQuery: () => ({ sql: '', parameters: [] }),
          executeQuery: async () => ({ rows: [] }),
        }),
        selectFrom: (table: string) => {
          const wheres: Array<[string, string, unknown]> = []
          let isCount = false
          let limit: number | null = null
          const chain: any = {
            select: (sel: unknown) => {
              if (!Array.isArray(sel)) isCount = true
              return chain
            },
            where: (col: string, op: string, val: unknown) => {
              wheres.push([col, op, val])
              return chain
            },
            limit: (count: number) => {
              limit = count
              return chain
            },
            execute: async () => {
              if (table === 'search_token_entity_types') {
                entityTypeQueries.push({ via, op: 'select' })
                const nameWhere = wheres.find(([col]) => col === 'name')
                const names = Array.isArray(nameWhere?.[2]) ? (nameWhere![2] as string[]) : []
                return names
                  .filter((name) => entityTypes.has(name))
                  .map((name) => ({ id: entityTypes.get(name), name }))
              }
              if (table === 'search_token_fields') {
                const nameWhere = wheres.find(([col]) => col === 'name')
                const names = Array.isArray(nameWhere?.[2]) ? (nameWhere![2] as string[]) : []
                fieldLookups.push({ via, names })
                return names
                  .filter((name) => fields.has(name))
                  .map((name) => ({ id: fields.get(name), name }))
              }
              if (table === 'search_tokens' || table === 'search_tokens_v2') {
                const matched = tokenRows.filter((row) => wheres.every((w) => matchWhere(row, w)))
                if (isCount) {
                  tokenReads.push({ table, via, kind: 'count', limit, rowCount: 1 })
                  return [{ token_count: String(matched.length) }]
                }
                const limited = limit === null ? matched : matched.slice(0, limit)
                tokenReads.push({ table, via, kind: 'rows', limit, rowCount: limited.length })
                return limited
              }
              return []
            },
          }
          return chain
        },
        insertInto: (table: string) => {
          let pendingValues: any[] = []
          const chain: any = {
            values: (values: any) => {
              pendingValues = Array.isArray(values) ? values : [values]
              return chain
            },
            onConflict: () => chain,
            execute: async () => {
              if (table === 'search_token_entity_types') {
                entityTypeQueries.push({ via, op: 'insert' })
                for (const row of pendingValues) {
                  if (!entityTypes.has(row.name)) entityTypes.set(row.name, nextEntityTypeId++)
                }
              } else if (table === 'search_token_fields') {
                for (const row of pendingValues) {
                  if (!fields.has(row.name)) fields.set(row.name, nextFieldId++)
                }
              } else if (table === 'search_tokens' || table === 'search_tokens_v2') {
                for (const row of pendingValues) tokenRows.push({ ...row })
              }
              return []
            },
          }
          return chain
        },
        deleteFrom: (table: string) => {
          const wheres: Array<[string, string, unknown]> = []
          const chain: any = {
            where: (col: string, op: string, val: unknown) => {
              wheres.push([col, op, val])
              return chain
            },
            execute: async () => {
              if (table === 'search_tokens' || table === 'search_tokens_v2') {
                deleteCalls.push({ table, via, wheres: [...wheres] })
                const kept = tokenRows.filter((row) => !wheres.every((w) => matchWhere(row, w)))
                tokenRows.length = 0
                tokenRows.push(...kept)
              }
              return []
            },
          }
          return chain
        },
      }
      return exec
    }

    const callerTrx = makeExecutor('caller-trx', true)
    const db = {
      ...makeExecutor('db', false),
      transaction: () => ({
        setIsolationLevel: () => ({
          execute: async (cb: (trx: unknown) => Promise<void>) => cb(makeExecutor('own-trx', true)),
        }),
        execute: async (cb: (trx: unknown) => Promise<void>) => cb(makeExecutor('own-trx', true)),
      }),
    } as unknown as Kysely<any>

    return {
      db,
      callerTrx,
      tokenRows,
      fieldLookups,
      entityTypeQueries,
      deleteCalls,
      tokenReads,
      fields,
      entityTypes,
      ensureField: (name: string) => {
        if (!fields.has(name)) fields.set(name, nextFieldId++)
        return fields.get(name)!
      },
    }
  }

  it('does not query search_token_fields for unconditionally non-indexable columns on live compact writes', async () => {
    const store = createCompactStore()
    const baseDoc = {
      id: RECORD_UUID,
      tenant_id: TENANT_UUID,
      organization_id: ORG_UUID,
      customer_id: '55555555-5555-4555-8555-555555555555',
      'parent.id': '66666666-6666-4666-8666-666666666666',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      deleted_at: null,
      published_at: '2026-01-02T00:00:00Z',
      search_text: 'alpha widget aggregate',
      icon: 'box',
      color: '#ff00aa',
      appearance_icon: 'star',
      appearance_color: '#112233',
      title: 'alpha widget',
    }

    // Warm up dictionary cache on first write.
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: baseDoc,
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    store.fieldLookups.length = 0

    // Subsequent full-record write with non-indexable metadata, booleans, enums, and cleared fields
    // must issue ZERO search_token_fields queries because full-record replacement deletes by record scope.
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { ...baseDoc, is_active: true, status: 'active', notes: '', color: '', title: 'beta widget' },
      encryptedFields: new Set(['color']),
      guardCiphertext: false,
    })

    expect(store.fieldLookups).toEqual([])
    expect(store.tokenRows.length).toBeGreaterThan(0)

    // Partial-doc callers (`scopeDeleteToDocFields: true`) still scope deletes to doc fields and
    // look up indexable/encrypted fields (like `notes` or encrypted `color`) while skipping metadata.
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { ...baseDoc, title: 'gamma widget', notes: '', color: '' },
        encryptedFields: new Set(['color']),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )
    const lookedUpNames = store.fieldLookups.flatMap((entry) => entry.names)
    expect(lookedUpNames).toContain('notes')
    expect(lookedUpNames).toContain('color')
    expect(lookedUpNames).not.toContain('id')
    expect(lookedUpNames).not.toContain('tenant_id')
    expect(lookedUpNames).not.toContain('created_at')
    expect(lookedUpNames).not.toContain('search_text')
    expect(lookedUpNames).not.toContain('icon')
  })

  it('routes all dictionary queries through options.trx instead of outer db to avoid pool self-deadlock', async () => {
    const store = createCompactStore()

    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { id: RECORD_UUID, title: 'alpha widget' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { trx: store.callerTrx },
    )

    expect(store.entityTypeQueries.length).toBeGreaterThan(0)
    expect(store.entityTypeQueries.every((entry) => entry.via === 'caller-trx')).toBe(true)
    expect(store.fieldLookups.every((entry) => entry.via === 'caller-trx')).toBe(true)

    // Zero-token rewrite and delete inside caller trx must also stay on caller-trx.
    store.entityTypeQueries.length = 0
    store.fieldLookups.length = 0
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { id: RECORD_UUID, title: '' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { trx: store.callerTrx },
    )
    expect(store.entityTypeQueries.every((entry) => entry.via === 'caller-trx')).toBe(true)

    store.entityTypeQueries.length = 0
    await deleteSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
      },
      { trx: store.callerTrx },
    )
    expect(store.entityTypeQueries.length).toBeGreaterThan(0)
    expect(store.entityTypeQueries.every((entry) => entry.via === 'caller-trx')).toBe(true)
  })

  it('C2: preserves non-doc tokens (e.g. l10n:*) on zero-token partial-doc write without ciphertext fields', async () => {
    const store = createCompactStore()

    // Seed both `title` and `l10n:pl:title` via a full-record write.
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget', 'l10n:pl:title': 'polski produkt' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    const titleFieldId = store.fields.get('title')!
    const l10nFieldId = store.fields.get('l10n:pl:title')!
    expect(store.tokenRows.some((r) => r.field === titleFieldId)).toBe(true)
    expect(store.tokenRows.some((r) => r.field === l10nFieldId)).toBe(true)

    // Partial-doc write with 0 tokens and NO ciphertext fields must delete ONLY `title`, keeping `l10n:pl:title`.
    store.deleteCalls.length = 0
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { title: '' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )

    expect(store.tokenRows.some((r) => r.field === titleFieldId)).toBe(false)
    expect(store.tokenRows.some((r) => r.field === l10nFieldId)).toBe(true)
    expect(store.deleteCalls).toHaveLength(1)
    expect(store.deleteCalls[0]!.wheres).toContainEqual(['field', 'in', [titleFieldId]])
  })

  it('C2: returns early without unscoped DELETE when partial-doc zero-token fields are empty or unknown in dictionary', async () => {
    const store = createCompactStore()

    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { 'l10n:pl:title': 'polski produkt' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })
    const countBefore = store.tokenRows.length
    expect(countBefore).toBeGreaterThan(0)

    store.deleteCalls.length = 0
    // Empty doc with scopeDeleteToDocFields: true
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: {},
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )
    // Doc whose only field has never been allocated in search_token_fields
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { never_indexed_field: '' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )

    expect(store.deleteCalls).toEqual([])
    expect(store.tokenRows).toHaveLength(countBefore)
  })

  it('M1: resolves scopeDeleteToDocFields inside the shadow-locked transaction, bypassing the 5s negative cache', async () => {
    const store = createCompactStore()

    // Seed `title` and `l10n:pl:title`.
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget', 'l10n:pl:title': 'polski produkt' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    // Populate the 5s negative cache for `notes` on non-transactional `db` before `notes` exists.
    const initialLookup = await lookupSearchTokenFieldIds(store.db, ['notes'])
    expect(initialLookup.size).toBe(0)

    // Simulate a concurrent worker allocating `notes` and inserting a token row for it.
    const notesFieldId = store.ensureField('notes')
    const entityTypeId = store.entityTypes.get(ENTITY_TYPE)!
    store.tokenRows.push({
      token_hash: '9999',
      tenant_id: TENANT_UUID,
      organization_id: ORG_UUID,
      entity_id: RECORD_UUID,
      entity_type: entityTypeId,
      field: notesFieldId,
      key_version: 1,
    })

    // Non-empty partial-doc write clearing `notes` must resolve `notes` on `own-trx` (bypassing negative cache)
    // and delete the stale `notes` token while preserving `l10n:pl:title`.
    store.fieldLookups.length = 0
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { title: 'beta widget', notes: '' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )

    expect(store.fieldLookups.some((entry) => entry.via === 'own-trx' && entry.names.includes('notes'))).toBe(true)
    expect(store.fieldLookups.some((entry) => entry.via === 'db' && entry.names.includes('notes'))).toBe(false)
    expect(store.tokenRows.some((r) => r.field === notesFieldId)).toBe(false)
    expect(store.tokenRows.some((r) => r.field === store.fields.get('l10n:pl:title'))).toBe(true)

    // Repeat the same negative-cache bypass check for a 0-token partial-doc write clearing `summary`.
    const initialSummaryLookup = await lookupSearchTokenFieldIds(store.db, ['summary'])
    expect(initialSummaryLookup.size).toBe(0)
    const summaryFieldId = store.ensureField('summary')
    store.tokenRows.push({
      token_hash: '8888',
      tenant_id: TENANT_UUID,
      organization_id: ORG_UUID,
      entity_id: RECORD_UUID,
      entity_type: entityTypeId,
      field: summaryFieldId,
      key_version: 1,
    })

    store.fieldLookups.length = 0
    await replaceSearchTokensForRecord(
      store.db,
      {
        entityType: ENTITY_TYPE,
        recordId: RECORD_UUID,
        tenantId: TENANT_UUID,
        organizationId: ORG_UUID,
        doc: { summary: '' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      { scopeDeleteToDocFields: true },
    )

    expect(store.fieldLookups.some((entry) => entry.via === 'own-trx' && entry.names.includes('summary'))).toBe(true)
    expect(store.tokenRows.some((r) => r.field === summaryFieldId)).toBe(false)
    expect(store.tokenRows.some((r) => r.field === store.fields.get('l10n:pl:title'))).toBe(true)
  })

  it('fails closed without deleting existing compact tokens when encryptedFields is null or undefined, and rewrites on domain change (#11995)', async () => {
    const store = createCompactStore()

    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })
    const plaintextRows = store.tokenRows.map((row) => ({ ...row }))
    expect(plaintextRows.length).toBeGreaterThan(0)

    // Failing closed on null/undefined encryptedFields must leave existing tokens untouched with zero DELETEs.
    store.deleteCalls.length = 0
    for (const missing of [null, undefined] as const) {
      let caught: unknown
      try {
        await replaceSearchTokensForRecord(store.db, {
          entityType: ENTITY_TYPE,
          recordId: RECORD_UUID,
          tenantId: TENANT_UUID,
          organizationId: ORG_UUID,
          doc: { title: '' },
          encryptedFields: missing,
          guardCiphertext: false,
        })
      } catch (err) {
        caught = err
      }
      expect(isEncryptionUnavailableError(caught)).toBe(true)
    }
    expect(store.deleteCalls).toEqual([])
    expect(store.tokenRows).toEqual(plaintextRows)

    // Switching `title` from plaintext to encrypted produces distinct HMAC hashes, so unchanged-skip
    // must NOT fire and stored hashes must change.
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(['title']),
      guardCiphertext: false,
    })
    expect(store.deleteCalls).toHaveLength(1)
    expect(store.tokenRows.map((r) => r.token_hash)).not.toEqual(plaintextRows.map((r) => r.token_hash))
  })

  it('B1: folds compact_v2 unchanged compare into a single LIMIT (rows.length + 1) SELECT inside the shadow-locked tx', async () => {
    const store = createCompactStore()

    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })
    const expectedCount = store.tokenRows.length
    expect(expectedCount).toBeGreaterThan(0)

    // Unchanged rewrite: exactly one SELECT with LIMIT (rows.length + 1), zero count(*), zero DELETEs.
    store.tokenReads.length = 0
    store.deleteCalls.length = 0
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    expect(store.tokenReads).toEqual([
      {
        table: 'search_tokens',
        via: 'own-trx',
        kind: 'rows',
        limit: expectedCount + 1,
        rowCount: expectedCount,
      },
    ])
    expect(store.deleteCalls).toEqual([])

    // Runaway extra stored rows: single LIMIT (rows.length + 1) read detects surplus without scanning all rows and rewrites.
    const entityTypeId = store.entityTypes.get(ENTITY_TYPE)!
    const titleFieldId = store.fields.get('title')!
    for (let i = 0; i < 50; i += 1) {
      store.tokenRows.push({
        token_hash: String(10_000 + i),
        tenant_id: TENANT_UUID,
        organization_id: ORG_UUID,
        entity_id: RECORD_UUID,
        entity_type: entityTypeId,
        field: titleFieldId,
        key_version: 1,
      })
    }

    store.tokenReads.length = 0
    store.deleteCalls.length = 0
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    expect(store.tokenReads).toEqual([
      {
        table: 'search_tokens',
        via: 'own-trx',
        kind: 'rows',
        limit: expectedCount + 1,
        rowCount: expectedCount + 1,
      },
    ])
    expect(store.deleteCalls).toHaveLength(1)
    expect(store.tokenRows).toHaveLength(expectedCount)

    // Same row count but stale hash content: single LIMIT (rows.length + 1) read detects tally mismatch and rewrites.
    store.tokenRows[0] = { ...store.tokenRows[0], token_hash: '999999999' }
    store.tokenReads.length = 0
    store.deleteCalls.length = 0
    await replaceSearchTokensForRecord(store.db, {
      entityType: ENTITY_TYPE,
      recordId: RECORD_UUID,
      tenantId: TENANT_UUID,
      organizationId: ORG_UUID,
      doc: { title: 'alpha widget' },
      encryptedFields: new Set(),
      guardCiphertext: false,
    })

    expect(store.tokenReads).toEqual([
      {
        table: 'search_tokens',
        via: 'own-trx',
        kind: 'rows',
        limit: expectedCount + 1,
        rowCount: expectedCount,
      },
    ])
    expect(store.deleteCalls).toHaveLength(1)
    expect(store.tokenRows.some((r) => r.token_hash === '999999999')).toBe(false)
    expect(store.tokenRows).toHaveLength(expectedCount)
  })
})
