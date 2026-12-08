import type { Kysely } from 'kysely'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { setSearchTokenStorageModeForTests, type SearchTokenStorageMode } from '@open-mercato/shared/lib/search/storageMode'
import { deleteSearchTokensForRecord, replaceSearchTokensForBatch } from '../lib/search-tokens'

const TENANT_1 = '11111111-1111-4111-8111-111111111111'
const TENANT_2 = '11111111-1111-4111-8111-222222222222'
const ORG_1 = '22222222-2222-4222-8222-111111111111'
const ORG_2 = '22222222-2222-4222-8222-222222222222'
const RECORD_A = '33333333-3333-4333-8333-00000000000a'
const RECORD_B = '33333333-3333-4333-8333-00000000000b'
const ENTITY_ORDER = 'sales:sales_order'
const ENTITY_PRODUCT = 'catalog:catalog_product'

function createDualModeStore(mode: SearchTokenStorageMode) {
  clearSearchTokenDictionaryCache()
  setSearchTokenStorageModeForTests(mode)

  const entityTypes = new Map<string, number>()
  const fields = new Map<string, number>()
  let nextEntityTypeId = 1
  let nextFieldId = 1
  let nextRowId = 1

  const tables: Record<string, Array<Record<string, unknown>>> = {
    search_tokens: [],
    search_tokens_v2: [],
  }
  const lockCalls: Array<{ keys: string[] }> = []
  const deleteCalls: Array<{ table: string; wheres: Array<[string, string, unknown]> }> = []
  let transactionCount = 0

  const matchWhere = (row: Record<string, unknown>, [col, op, val]: [string, string, unknown]): boolean => {
    if (op === 'is') return (row[col] ?? null) === val
    if (op === '=') return String(row[col]) === String(val)
    if (op === 'in') return (val as unknown[]).map(String).includes(String(row[col]))
    if (op === 'not in') return !(val as unknown[]).map(String).includes(String(row[col]))
    return true
  }

  const extractLockKeys = (node: any): string[] => {
    const keys: string[] = []
    const walk = (value: unknown) => {
      if (!value || typeof value !== 'object') return
      if (Array.isArray(value)) {
        for (const item of value) walk(item)
        return
      }
      const rec = value as Record<string, unknown>
      if (rec.kind === 'ValueNode') {
        if (typeof rec.value === 'string' && rec.value.startsWith('om:st:')) {
          keys.push(rec.value)
        } else if (Array.isArray(rec.value)) {
          for (const item of rec.value) {
            if (typeof item === 'string' && item.startsWith('om:st:')) keys.push(item)
          }
        }
      }
      for (const child of Object.values(rec)) walk(child)
    }
    walk(node)
    return keys
  }

  const makeExecutor = (isTransaction: boolean) => ({
    isTransaction,
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: '', parameters: extractLockKeys(node) }),
      executeQuery: async (compiled: { parameters: string[] }) => {
        if (compiled.parameters.length > 0) {
          lockCalls.push({ keys: compiled.parameters })
        }
        return { rows: [] }
      },
    }),
    selectFrom: (table: string) => {
      const wheres: Array<[string, string, unknown]> = []
      let groupedBy: string | null = null
      let columns: string[] | null = null
      let limit: number | null = null
      const chain: any = {
        select: (sel: unknown) => {
          columns = Array.isArray(sel) ? sel.filter((c) => typeof c === 'string').map(String) : null
          return chain
        },
        where: (col: string, op: string, val: unknown) => {
          wheres.push([col, op, val])
          return chain
        },
        groupBy: (col: string) => {
          groupedBy = String(col)
          return chain
        },
        limit: (count: number) => {
          limit = count
          return chain
        },
        execute: async () => {
          if (table === 'search_token_entity_types') {
            const nameWhere = wheres.find(([col]) => col === 'name')
            const names = Array.isArray(nameWhere?.[2]) ? (nameWhere![2] as string[]) : []
            return names.filter((n) => entityTypes.has(n)).map((n) => ({ id: entityTypes.get(n), name: n }))
          }
          if (table === 'search_token_fields') {
            const nameWhere = wheres.find(([col]) => col === 'name')
            const names = Array.isArray(nameWhere?.[2]) ? (nameWhere![2] as string[]) : []
            return names.filter((n) => fields.has(n)).map((n) => ({ id: fields.get(n), name: n }))
          }
          const rows = tables[table] ?? []
          const matched = rows.filter((row) => wheres.every((w) => matchWhere(row, w)))
          if (groupedBy) {
            const counts = new Map<string, number>()
            for (const row of matched) {
              const key = String(row[groupedBy])
              counts.set(key, (counts.get(key) ?? 0) + 1)
            }
            return Array.from(counts.entries()).map(([k, count]) => ({ [groupedBy!]: k, token_count: String(count) }))
          }
          if (!columns) return [{ token_count: String(matched.length) }]
          return limit === null ? matched : matched.slice(0, limit)
        },
      }
      return chain
    },
    insertInto: (table: string) => {
      let pending: any[] = []
      const chain: any = {
        values: (values: any) => {
          pending = Array.isArray(values) ? values : [values]
          return chain
        },
        onConflict: () => chain,
        execute: async () => {
          if (table === 'search_token_entity_types') {
            for (const row of pending) {
              if (!entityTypes.has(row.name)) entityTypes.set(row.name, nextEntityTypeId++)
            }
          } else if (table === 'search_token_fields') {
            for (const row of pending) {
              if (!fields.has(row.name)) fields.set(row.name, nextFieldId++)
            }
          } else if (tables[table]) {
            for (const row of pending) {
              tables[table].push({ __rowId: nextRowId++, ...row })
            }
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
          if (tables[table]) {
            deleteCalls.push({ table, wheres: [...wheres] })
            const kept = tables[table].filter((row) => !wheres.every((w) => matchWhere(row, w)))
            tables[table].length = 0
            tables[table].push(...kept)
          }
          return []
        },
      }
      return chain
    },
  })

  const db = {
    ...makeExecutor(false),
    transaction: () => ({
      setIsolationLevel: () => ({
        execute: async (cb: (trx: unknown) => Promise<void>) => {
          transactionCount += 1
          return cb(makeExecutor(true))
        },
      }),
      execute: async (cb: (trx: unknown) => Promise<void>) => {
        transactionCount += 1
        return cb(makeExecutor(true))
      },
    }),
  } as unknown as Kysely<any>

  return {
    db,
    tables,
    entityTypes,
    fields,
    lockCalls,
    deleteCalls,
    get transactionCount() {
      return transactionCount
    },
  }
}

describe('search-tokens batch deletion, scopeDeleteToDocFields, anyOrganization, and legacy grouping', () => {
  const prevEnv = {
    enabled: process.env.OM_SEARCH_ENABLED,
    partials: process.env.OM_SEARCH_ENABLE_PARTIAL,
    instanceKey: process.env.OM_SEARCH_TOKEN_INSTANCE_KEY,
  }

  beforeEach(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'false'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
    clearSearchTokenDictionaryCache()
    if (prevEnv.enabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = prevEnv.enabled
    if (prevEnv.partials === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
    else process.env.OM_SEARCH_ENABLE_PARTIAL = prevEnv.partials
    if (prevEnv.instanceKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = prevEnv.instanceKey
  })

  it('C1: deletes and shadow-locks 0-token records in a mixed compact_v2 batch', async () => {
    const store = createDualModeStore('compact_v2')

    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'alpha widget' }, encryptedFields: new Set(), guardCiphertext: false },
      { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'beta gadget' }, encryptedFields: new Set(), guardCiphertext: false },
    ])
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_A)).toBe(true)
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_B)).toBe(true)

    const aRowIdsBefore = store.tables.search_tokens.filter((r) => r.entity_id === RECORD_A).map((r) => r.__rowId)
    store.lockCalls.length = 0

    // Mixed batch: RECORD_A unchanged (has tokens), RECORD_B cleared (0 tokens).
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'alpha widget' }, encryptedFields: new Set(), guardCiphertext: false },
      { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
    ])

    // Both RECORD_A and RECORD_B must have been shadow-locked.
    const lockedKeys = store.lockCalls.flatMap((c) => c.keys)
    expect(lockedKeys).toContain(`om:st:${ENTITY_ORDER}:${RECORD_A}`)
    expect(lockedKeys).toContain(`om:st:${ENTITY_ORDER}:${RECORD_B}`)

    // RECORD_B tokens must be gone; RECORD_A tokens must remain untouched.
    expect(store.tables.search_tokens.filter((r) => r.entity_id === RECORD_B)).toEqual([])
    expect(store.tables.search_tokens.filter((r) => r.entity_id === RECORD_A).map((r) => r.__rowId)).toEqual(aRowIdsBefore)
  })

  it('C1: deletes and shadow-locks 0-token records in a mixed legacy_v1_with_shadow batch', async () => {
    const store = createDualModeStore('legacy_v1_with_shadow')

    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'alpha widget' }, encryptedFields: new Set(), guardCiphertext: false },
      { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'beta gadget' }, encryptedFields: new Set(), guardCiphertext: false },
    ])
    expect(store.tables.search_tokens_v2.some((r) => r.entity_id === RECORD_B)).toBe(true)

    store.lockCalls.length = 0
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'gamma widget' }, encryptedFields: new Set(), guardCiphertext: false },
      { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
    ])

    const lockedKeys = store.lockCalls.flatMap((c) => c.keys)
    expect(lockedKeys).toContain(`om:st:${ENTITY_ORDER}:${RECORD_B}`)
    expect(store.tables.search_tokens.filter((r) => r.entity_id === RECORD_B)).toEqual([])
    expect(store.tables.search_tokens_v2.filter((r) => r.entity_id === RECORD_B)).toEqual([])
    expect(store.tables.search_tokens_v2.some((r) => r.entity_id === RECORD_A)).toBe(true)
  })

  it('M6: compact_v2 batch with scopeDeleteToDocFields preserves l10n:* tokens on mixed and all-0-token batches', async () => {
    const store = createDualModeStore('compact_v2')

    // Seed both records with `title` and `l10n:pl:title`.
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'alpha widget', 'l10n:pl:title': 'alfa polski' }, encryptedFields: new Set(), guardCiphertext: false },
      { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'beta gadget', 'l10n:pl:title': 'beta polski' }, encryptedFields: new Set(), guardCiphertext: false },
    ])
    const titleFieldId = store.fields.get('title')!
    const l10nFieldId = store.fields.get('l10n:pl:title')!
    const l10nIdsBefore = store.tables.search_tokens.filter((r) => r.field === l10nFieldId).map((r) => r.__rowId)
    expect(l10nIdsBefore.length).toBeGreaterThan(0)

    // Mixed partial-doc batch: RECORD_A updates `title`, RECORD_B clears `title`. `l10n:pl:title` must survive for both.
    await replaceSearchTokensForBatch(
      store.db,
      [
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'gamma widget' }, encryptedFields: new Set(), guardCiphertext: false },
        { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
      ],
      { scopeDeleteToDocFields: true },
    )

    expect(store.tables.search_tokens.filter((r) => r.field === l10nFieldId).map((r) => r.__rowId)).toEqual(l10nIdsBefore)
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_A && r.field === titleFieldId)).toBe(true)
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_B && r.field === titleFieldId)).toBe(false)

    // Re-running with identical partial doc must skip rewrite (storedCounts scoped to `includeFieldIds`).
    store.deleteCalls.length = 0
    await replaceSearchTokensForBatch(
      store.db,
      [
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'gamma widget' }, encryptedFields: new Set(), guardCiphertext: false },
        { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
      ],
      { scopeDeleteToDocFields: true },
    )
    expect(store.deleteCalls).toEqual([])

    // All-0-token partial-doc batch with unknown field must return early without deleting anything.
    await replaceSearchTokensForBatch(
      store.db,
      [
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { never_indexed: '' }, encryptedFields: new Set(), guardCiphertext: false },
      ],
      { scopeDeleteToDocFields: true },
    )
    expect(store.deleteCalls).toEqual([])
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_A && r.field === titleFieldId)).toBe(true)

    // All-0-token partial-doc batch clearing `title` must delete ONLY `title` and keep `l10n:pl:title`.
    await replaceSearchTokensForBatch(
      store.db,
      [
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
      ],
      { scopeDeleteToDocFields: true },
    )
    expect(store.tables.search_tokens.some((r) => r.entity_id === RECORD_A && r.field === titleFieldId)).toBe(false)
    expect(store.tables.search_tokens.filter((r) => r.field === l10nFieldId).map((r) => r.__rowId)).toEqual(l10nIdsBefore)
  })

  it.each<SearchTokenStorageMode>(['compact_v2', 'legacy_v1', 'legacy_v1_with_shadow'])(
    'M6: deleteSearchTokensForRecord with anyOrganization: true deletes across organizations while preserving other tenants (%s)',
    async (mode) => {
      const store = createDualModeStore(mode)

      await replaceSearchTokensForBatch(store.db, [
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'org one' }, encryptedFields: new Set(), guardCiphertext: false },
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_2, doc: { title: 'org two' }, encryptedFields: new Set(), guardCiphertext: false },
        { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_2, organizationId: ORG_1, doc: { title: 'other tenant' }, encryptedFields: new Set(), guardCiphertext: false },
      ])

      const activeTables = mode === 'legacy_v1_with_shadow'
        ? ['search_tokens', 'search_tokens_v2']
        : ['search_tokens']

      // Without anyOrganization and with organizationId omitted, org-scoped rows are NOT deleted.
      await deleteSearchTokensForRecord(store.db, {
        entityType: ENTITY_ORDER,
        recordId: RECORD_A,
        tenantId: TENANT_1,
      })
      for (const tbl of activeTables) {
        expect(store.tables[tbl].some((r) => r.tenant_id === TENANT_1 && r.organization_id === ORG_1)).toBe(true)
        expect(store.tables[tbl].some((r) => r.tenant_id === TENANT_1 && r.organization_id === ORG_2)).toBe(true)
      }

      // With anyOrganization: true, all orgs under TENANT_1 are deleted while TENANT_2 stays intact.
      await deleteSearchTokensForRecord(store.db, {
        entityType: ENTITY_ORDER,
        recordId: RECORD_A,
        tenantId: TENANT_1,
        anyOrganization: true,
      })
      for (const tbl of activeTables) {
        expect(store.tables[tbl].filter((r) => r.tenant_id === TENANT_1)).toEqual([])
        expect(store.tables[tbl].some((r) => r.tenant_id === TENANT_2 && r.organization_id === ORG_1)).toBe(true)
      }
    },
  )

  it('M6: groups legacy batch payloads by entityType and scopes 0-token legacy deletes by tenant_id/organization_id', async () => {
    const store = createDualModeStore('legacy_v1')

    // Multi-entity batch in legacy_v1.
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'first order' }, guardCiphertext: false },
      { entityType: ENTITY_PRODUCT, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'first product' }, guardCiphertext: false },
    ])
    expect(store.tables.search_tokens.some((r) => r.entity_type === ENTITY_ORDER)).toBe(true)
    expect(store.tables.search_tokens.some((r) => r.entity_type === ENTITY_PRODUCT)).toBe(true)

    // Update both entity types in a single mixed-entity batch: second entity's old tokens must be replaced cleanly.
    const productCountBefore = store.tables.search_tokens.filter((r) => r.entity_type === ENTITY_PRODUCT).length
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'second order' }, guardCiphertext: false },
      { entityType: ENTITY_PRODUCT, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'second product' }, guardCiphertext: false },
    ])
    const productRowsAfter = store.tables.search_tokens.filter((r) => r.entity_type === ENTITY_PRODUCT)
    expect(productRowsAfter).toHaveLength(productCountBefore)

    // Seed same recordId in a different tenant/org, then send an all-0-token legacy batch for TENANT_1/ORG_1.
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_2, organizationId: ORG_2, doc: { title: 'tenant two order' }, guardCiphertext: false },
    ])
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, guardCiphertext: false },
    ])

    expect(
      store.tables.search_tokens.filter((r) => r.entity_type === ENTITY_ORDER && r.tenant_id === TENANT_1 && r.organization_id === ORG_1),
    ).toEqual([])
    expect(
      store.tables.search_tokens.some((r) => r.entity_type === ENTITY_ORDER && r.tenant_id === TENANT_2 && r.organization_id === ORG_2),
    ).toBe(true)
  })

  it('fails closed BEFORE any DELETE/INSERT in compact_v2 batch when any payload has null or undefined encryptedFields (#11995)', async () => {
    const store = createDualModeStore('compact_v2')
    await replaceSearchTokensForBatch(store.db, [
      { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'existing alpha' }, encryptedFields: new Set(), guardCiphertext: false },
    ])
    const rowsBefore = [...store.tables.search_tokens]
    expect(rowsBefore.length).toBeGreaterThan(0)

    store.deleteCalls.length = 0
    for (const missing of [null, undefined] as const) {
      let caught: unknown
      try {
        await replaceSearchTokensForBatch(store.db, [
          { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'updated' }, encryptedFields: new Set(), guardCiphertext: false },
          { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'sensitive' }, encryptedFields: missing, guardCiphertext: false },
        ])
      } catch (err) {
        caught = err
      }
      expect(isEncryptionUnavailableError(caught)).toBe(true)
    }
    expect(store.deleteCalls).toEqual([])
    expect(store.tables.search_tokens).toEqual(rowsBefore)
  })

  it.each<SearchTokenStorageMode>(['compact_v2', 'legacy_v1'])(
    'M5: buckets scopeDeleteToDocFields by each payload field set and skips empty-doc records (%s)',
    async (mode) => {
      const RECORD_C = '33333333-3333-4333-8333-00000000000c'
      const store = createDualModeStore(mode)

      // Seed three records with `title`, `notes`, and `l10n:pl:title`.
      await replaceSearchTokensForBatch(store.db, [
        {
          entityType: ENTITY_ORDER,
          recordId: RECORD_A,
          tenantId: TENANT_1,
          organizationId: ORG_1,
          doc: { title: 'alpha title', notes: 'alpha notes', 'l10n:pl:title': 'alfa polski' },
          encryptedFields: new Set(),
          guardCiphertext: false,
        },
        {
          entityType: ENTITY_ORDER,
          recordId: RECORD_B,
          tenantId: TENANT_1,
          organizationId: ORG_1,
          doc: { title: 'beta title', notes: 'beta notes', 'l10n:pl:title': 'beta polski' },
          encryptedFields: new Set(),
          guardCiphertext: false,
        },
        {
          entityType: ENTITY_ORDER,
          recordId: RECORD_C,
          tenantId: TENANT_1,
          organizationId: ORG_1,
          doc: { title: 'gamma title', notes: 'gamma notes', 'l10n:pl:title': 'gamma polski' },
          encryptedFields: new Set(),
          guardCiphertext: false,
        },
      ])

      const fieldVal = (name: string) => (mode === 'compact_v2' ? store.fields.get(name)! : name)
      const rowIdsFor = (recordId: string, fieldName: string) =>
        store.tables.search_tokens
          .filter((r) => r.entity_id === recordId && r.field === fieldVal(fieldName))
          .map((r) => r.__rowId)
          .sort()

      const aNotesBefore = rowIdsFor(RECORD_A, 'notes')
      const aL10nBefore = rowIdsFor(RECORD_A, 'l10n:pl:title')
      const bTitleBefore = rowIdsFor(RECORD_B, 'title')
      const bL10nBefore = rowIdsFor(RECORD_B, 'l10n:pl:title')
      const cTitleBefore = rowIdsFor(RECORD_C, 'title')
      const cNotesBefore = rowIdsFor(RECORD_C, 'notes')
      const cL10nBefore = rowIdsFor(RECORD_C, 'l10n:pl:title')

      expect(aNotesBefore.length).toBeGreaterThan(0)
      expect(bTitleBefore.length).toBeGreaterThan(0)
      expect(cTitleBefore.length).toBeGreaterThan(0)

      // Mixed heterogeneous partial-doc batch + empty-doc record:
      // - RECORD_A only updates `title` -> `notes` and `l10n:pl:title` must survive untouched.
      // - RECORD_B only clears `notes` -> `title` and `l10n:pl:title` must survive untouched.
      // - RECORD_C passes empty doc `{}` -> ALL existing tokens must survive untouched.
      await replaceSearchTokensForBatch(
        store.db,
        [
          { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: 'delta title' }, encryptedFields: new Set(), guardCiphertext: false },
          { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: { notes: '' }, encryptedFields: new Set(), guardCiphertext: false },
          { entityType: ENTITY_ORDER, recordId: RECORD_C, tenantId: TENANT_1, organizationId: ORG_1, doc: {}, encryptedFields: new Set(), guardCiphertext: false },
        ],
        { scopeDeleteToDocFields: true },
      )

      expect(rowIdsFor(RECORD_A, 'title').length).toBeGreaterThan(0)
      expect(rowIdsFor(RECORD_A, 'notes')).toEqual(aNotesBefore)
      expect(rowIdsFor(RECORD_A, 'l10n:pl:title')).toEqual(aL10nBefore)

      expect(rowIdsFor(RECORD_B, 'notes')).toEqual([])
      expect(rowIdsFor(RECORD_B, 'title')).toEqual(bTitleBefore)
      expect(rowIdsFor(RECORD_B, 'l10n:pl:title')).toEqual(bL10nBefore)

      expect(rowIdsFor(RECORD_C, 'title')).toEqual(cTitleBefore)
      expect(rowIdsFor(RECORD_C, 'notes')).toEqual(cNotesBefore)
      expect(rowIdsFor(RECORD_C, 'l10n:pl:title')).toEqual(cL10nBefore)

      // All-zero-token heterogeneous partial-doc batch + empty-doc record:
      // - RECORD_A clears `title` only (`notes` + `l10n:pl:title` survive).
      // - RECORD_C clears `notes` only (`title` + `l10n:pl:title` survive).
      // - RECORD_B passes `{}` (`title` + `l10n:pl:title` survive).
      await replaceSearchTokensForBatch(
        store.db,
        [
          { entityType: ENTITY_ORDER, recordId: RECORD_A, tenantId: TENANT_1, organizationId: ORG_1, doc: { title: '' }, encryptedFields: new Set(), guardCiphertext: false },
          { entityType: ENTITY_ORDER, recordId: RECORD_B, tenantId: TENANT_1, organizationId: ORG_1, doc: {}, encryptedFields: new Set(), guardCiphertext: false },
          { entityType: ENTITY_ORDER, recordId: RECORD_C, tenantId: TENANT_1, organizationId: ORG_1, doc: { notes: '' }, encryptedFields: new Set(), guardCiphertext: false },
        ],
        { scopeDeleteToDocFields: true },
      )

      expect(rowIdsFor(RECORD_A, 'title')).toEqual([])
      expect(rowIdsFor(RECORD_A, 'notes')).toEqual(aNotesBefore)
      expect(rowIdsFor(RECORD_A, 'l10n:pl:title')).toEqual(aL10nBefore)

      expect(rowIdsFor(RECORD_B, 'title')).toEqual(bTitleBefore)
      expect(rowIdsFor(RECORD_B, 'l10n:pl:title')).toEqual(bL10nBefore)

      expect(rowIdsFor(RECORD_C, 'notes')).toEqual([])
      expect(rowIdsFor(RECORD_C, 'title')).toEqual(cTitleBefore)
      expect(rowIdsFor(RECORD_C, 'l10n:pl:title')).toEqual(cL10nBefore)
    },
  )
})
