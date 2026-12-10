import {
  clearDictionaryCache,
  createPostgresSearchTokenProvider,
  invalidateStorageModeCache,
  setStorageModeForTests,
  type LogicalBatchRecordEntry,
  type SearchTokenDbExecutor,
  type SearchTokenHostCallbacks,
  type SearchTokenKeySet,
} from '../index'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_A = '33333333-3333-4333-8333-333333333331'
const RECORD_B = '33333333-3333-4333-8333-333333333332'
const RECORD_EXCLUDED = '33333333-3333-4333-8333-333333333339'

const WRITE_KEY_SET: SearchTokenKeySet = {
  plaintext: { key: Buffer.alloc(32, 1), keyVersion: 1, scope: 'tenant', domain: 'plaintext' },
  encrypted: { key: Buffer.alloc(32, 2), keyVersion: 2, scope: 'tenant', domain: 'encrypted' },
}

function createMockHost(): SearchTokenHostCallbacks {
  return {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    reportError: jest.fn(),
    resolveReadKeys: jest.fn(async () => [WRITE_KEY_SET.plaintext]),
    resolveWriteKeySet: jest.fn(async () => WRITE_KEY_SET),
    hashSearchToken: jest.fn((token, km) => ({ hash: `${km.keyVersion}${token.length}`, keyVersion: km.keyVersion })),
    hashSearchTokenCandidates: jest.fn(() => ({ allHashes: [], hashesByWord: [] })),
    hashLegacyToken: jest.fn((token) => `legacy_${token}`),
    isDebugEnabled: () => false,
  }
}

type RecordedEvent =
  | { type: 'lock'; keys: string[] }
  | { type: 'delete'; table: string; entityType: unknown }
  | { type: 'insert'; table: string; count: number }
  | { type: 'transaction' }

function createMockExecutor(options: {
  isTransaction?: boolean
  forbidNestedTransaction?: boolean
} = {}) {
  const events: RecordedEvent[] = []
  const entityTypeIds = new Map<string, number>([
    ['alpha:entity', 1],
    ['zeta:entity', 2],
    ['excluded:entity', 3],
  ])
  const fieldIds = new Map<string, number>([
    ['title', 10],
    ['name', 11],
  ])

  const makeExecutor = (isTx: boolean): SearchTokenDbExecutor => {
    const exec: any = {
      ...(isTx ? { isTransaction: true } : {}),
      transaction: () => {
        if (options.forbidNestedTransaction) {
          throw new Error('must not open a nested transaction when input.trx is supplied')
        }
        events.push({ type: 'transaction' })
        const txExecutor = makeExecutor(true)
        return {
          setIsolationLevel: () => ({
            execute: async (cb: (trx: SearchTokenDbExecutor) => Promise<unknown>) => cb(txExecutor),
          }),
          execute: async (cb: (trx: SearchTokenDbExecutor) => Promise<unknown>) => cb(txExecutor),
        }
      },
      selectFrom: (table: string) => {
        const filters: Array<{ col: string; val: unknown }> = []
        const chain: any = {
          select: () => chain,
          where: (col: string, _op: string, val: unknown) => {
            filters.push({ col, val })
            return chain
          },
          groupBy: () => chain,
          limit: () => chain,
          execute: async () => {
            if (table === 'search_token_entity_types') {
              const nameFilter = filters.find((f) => f.col === 'name')
              if (nameFilter && typeof nameFilter.val === 'string') {
                const id = entityTypeIds.get(nameFilter.val)
                return id !== undefined ? [{ id, name: nameFilter.val }] : []
              }
              if (nameFilter && Array.isArray(nameFilter.val)) {
                return nameFilter.val
                  .filter((name): name is string => typeof name === 'string' && entityTypeIds.has(name))
                  .map((name) => ({ id: entityTypeIds.get(name)!, name }))
              }
              return Array.from(entityTypeIds.entries()).map(([name, id]) => ({ id, name }))
            }
            if (table === 'search_token_fields') {
              const nameFilter = filters.find((f) => f.col === 'name')
              if (nameFilter && Array.isArray(nameFilter.val)) {
                return nameFilter.val
                  .filter((name): name is string => typeof name === 'string' && fieldIds.has(name))
                  .map((name) => ({ id: fieldIds.get(name)!, name }))
              }
              return Array.from(fieldIds.entries()).map(([name, id]) => ({ id, name }))
            }
            return []
          },
        }
        return chain
      },
      deleteFrom: (table: string) => {
        let entityType: unknown = null
        const chain: any = {
          where: (col: string, _op: string, val: unknown) => {
            if (col === 'entity_type') entityType = val
            return chain
          },
          execute: async () => {
            events.push({ type: 'delete', table, entityType })
            return []
          },
        }
        return chain
      },
      insertInto: (table: string) => {
        let rows: unknown[] = []
        const chain: any = {
          values: (values: unknown) => {
            rows = Array.isArray(values) ? values : [values]
            return chain
          },
          onConflict: () => chain,
          returning: () => chain,
          execute: async () => {
            events.push({ type: 'insert', table, count: rows.length })
            return []
          },
        }
        return chain
      },
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: any) => {
          const parameters: unknown[] = []
          const visit = (cur: any) => {
            if (!cur || typeof cur !== 'object') return
            if (cur.kind === 'ValueNode') {
              parameters.push(cur.value)
              return
            }
            for (const value of Object.values(cur)) {
              if (Array.isArray(value)) value.forEach(visit)
              else if (value && typeof value === 'object') visit(value)
            }
          }
          visit(node)
          return { sql: JSON.stringify(node), parameters, query: node }
        },
        executeQuery: async (compiled: { sql: string; parameters: unknown[] }) => {
          if (compiled.sql.includes('pg_advisory_xact_lock')) {
            const keys = compiled.parameters.find((param) => Array.isArray(param)) as string[] | undefined
            events.push({ type: 'lock', keys: keys ? [...keys] : [] })
          }
          return { rows: [] }
        },
        withPlugins: () => ({}),
      }),
    }
    return exec as SearchTokenDbExecutor
  }

  return {
    executor: makeExecutor(options.isTransaction === true),
    events,
  }
}

function makeBatchEntry(overrides: Partial<LogicalBatchRecordEntry> & Pick<LogicalBatchRecordEntry, 'entityType' | 'recordId'>): LogicalBatchRecordEntry {
  return {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    tokens: [{ field: 'title', token: 'alpha', domain: 'plaintext' }],
    docFields: ['title'],
    compactDeleteCandidateFields: ['title'],
    legacyRows: [
      {
        entity_type: overrides.entityType,
        entity_id: String(overrides.recordId),
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        field: 'title',
        token_hash: 'legacy_alpha',
        token: null,
      },
    ],
    ...overrides,
  }
}

describe('PostgresSearchTokenProvider replaceForBatch transaction & locking behavior', () => {
  beforeEach(() => {
    clearDictionaryCache()
    invalidateStorageModeCache()
    setStorageModeForTests(null)
  })

  it('reuses an explicit input.trx without isTransaction=true across all storage modes without nesting transactions', async () => {
    for (const mode of ['compact_v2', 'legacy_v1', 'legacy_v1_with_shadow'] as const) {
      clearDictionaryCache()
      const provider = createPostgresSearchTokenProvider(createMockHost())
      provider.setStorageModeForTests(mode)
      const { executor: explicitTrx, events } = createMockExecutor({
        isTransaction: false,
        forbidNestedTransaction: true,
      })

      await provider.replaceForBatch(explicitTrx, {
        trx: explicitTrx,
        excludedRecords: [
          { entityType: 'excluded:entity', recordId: RECORD_EXCLUDED, organizationId: ORG_ID, tenantId: TENANT_ID },
        ],
        records: [
          makeBatchEntry({ entityType: 'zeta:entity', recordId: RECORD_B }),
          makeBatchEntry({ entityType: 'alpha:entity', recordId: RECORD_A, tokens: [], legacyRows: [] }),
        ],
      })

      expect(events.filter((e) => e.type === 'transaction')).toEqual([])
      expect(events.some((e) => e.type === 'delete')).toBe(true)
    }
  })

  it('acquires all shadow advisory locks once in sorted order before writes for multi-entity caller transactions', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')
    const { executor: callerTrx, events } = createMockExecutor({
      isTransaction: true,
      forbidNestedTransaction: true,
    })

    await provider.replaceForBatch(callerTrx, {
      trx: callerTrx,
      excludedRecords: [
        { entityType: 'excluded:entity', recordId: RECORD_EXCLUDED, organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      records: [
        makeBatchEntry({ entityType: 'zeta:entity', recordId: RECORD_B }),
        makeBatchEntry({ entityType: 'alpha:entity', recordId: RECORD_A }),
      ],
    })

    const lockEvents = events.filter((e): e is Extract<RecordedEvent, { type: 'lock' }> => e.type === 'lock')
    expect(lockEvents).toHaveLength(1)
    expect(lockEvents[0]!.keys).toEqual([
      `om:st:alpha:entity:${RECORD_A}`,
      `om:st:excluded:entity:${RECORD_EXCLUDED}`,
      `om:st:zeta:entity:${RECORD_B}`,
    ])

    // The single advisory lock must occur before any DELETE or INSERT statement.
    expect(events[0]?.type).toBe('lock')

    // Active entity writes must proceed in deterministic sorted entityType order (alpha id=1 before zeta id=2).
    const activeDeletes = events
      .filter((e): e is Extract<RecordedEvent, { type: 'delete' }> => e.type === 'delete' && e.entityType !== 3)
      .map((e) => e.entityType)
    expect(activeDeletes).toEqual([1, 2])
  })

  it('skips locking empty-token records with no compactDeleteCandidateFields when scopeDeleteToDocFields is enabled', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')
    const { executor: callerTrx, events } = createMockExecutor({
      isTransaction: true,
      forbidNestedTransaction: true,
    })

    await provider.replaceForBatch(callerTrx, {
      trx: callerTrx,
      scopeDeleteToDocFields: true,
      excludedRecords: [],
      records: [
        makeBatchEntry({
          entityType: 'alpha:entity',
          recordId: RECORD_A,
          tokens: [],
          docFields: ['title'],
          compactDeleteCandidateFields: [],
        }),
        makeBatchEntry({
          entityType: 'zeta:entity',
          recordId: RECORD_B,
          tokens: [{ field: 'title', token: 'hello', domain: 'plaintext' }],
          docFields: ['title'],
          compactDeleteCandidateFields: ['title'],
        }),
      ],
    })

    const lockEvents = events.filter((e): e is Extract<RecordedEvent, { type: 'lock' }> => e.type === 'lock')
    expect(lockEvents).toHaveLength(1)
    expect(lockEvents[0]!.keys).toEqual([`om:st:zeta:entity:${RECORD_B}`])
  })

  it('preserves per-phase short transactions and locks when running outside a caller transaction', async () => {
    const provider = createPostgresSearchTokenProvider(createMockHost())
    provider.setStorageModeForTests('compact_v2')
    const { executor: rootDb, events } = createMockExecutor({
      isTransaction: false,
      forbidNestedTransaction: false,
    })

    await provider.replaceForBatch(rootDb, {
      excludedRecords: [
        { entityType: 'excluded:entity', recordId: RECORD_EXCLUDED, organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      records: [
        makeBatchEntry({ entityType: 'zeta:entity', recordId: RECORD_B }),
        makeBatchEntry({ entityType: 'alpha:entity', recordId: RECORD_A }),
      ],
    })

    const txEvents = events.filter((e) => e.type === 'transaction')
    const lockEvents = events.filter((e): e is Extract<RecordedEvent, { type: 'lock' }> => e.type === 'lock')
    expect(txEvents).toHaveLength(3)
    expect(lockEvents).toHaveLength(3)
  })
})
