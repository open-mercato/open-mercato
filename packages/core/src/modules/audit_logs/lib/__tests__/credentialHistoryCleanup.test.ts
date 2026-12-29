/** @jest-environment node */
import {
  CREDENTIAL_HISTORY_RESOURCE_KINDS,
  DEFAULT_CREDENTIAL_HISTORY_BATCH_SIZE,
  createPgCredentialHistoryExecutor,
  stripCredentialHistory,
  type CredentialHistorySqlExecutor,
} from '../credentialHistoryCleanup'

type FakeRow = {
  id: string
  tenant_id: string | null
  resource_kind: string | null
  command_payload: unknown
  undo_token: string | null
  snapshot_before: unknown
  snapshot_after: unknown
  changes_json: unknown
  context_json: unknown
  stripped_at: Date | null
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase()
}

function createFakeStore(initialRows: FakeRow[], options: { failOnUpdateNumber?: number } = {}) {
  const rows = initialRows.map((row) => ({ ...row }))
  const statements: Array<{ sql: string; params: readonly unknown[] }> = []
  let updateCount = 0

  const execute: CredentialHistorySqlExecutor = async (sql, params = []) => {
    statements.push({ sql, params })
    const normalized = normalizeSql(sql)

    if (normalized.startsWith('select distinct "tenant_id"')) {
      const kinds = new Set(params.map(String))
      const tenants = Array.from(
        new Set(
          rows
            .filter((row) => row.stripped_at === null && row.resource_kind !== null && kinds.has(row.resource_kind))
            .map((row) => row.tenant_id),
        ),
      ).sort((a, b) => {
        if (a === null) return -1
        if (b === null) return 1
        return a.localeCompare(b)
      })
      return tenants.map((tenant_id) => ({ tenant_id }))
    }

    if (normalized.startsWith('select "id"')) {
      const isNullTenant = normalized.includes('"tenant_id" is null')
      let paramIndex = 0
      const tenantId = isNullTenant ? null : String(params[paramIndex++])
      const kinds = new Set(params.slice(paramIndex, paramIndex + CREDENTIAL_HISTORY_RESOURCE_KINDS.length).map(String))
      paramIndex += CREDENTIAL_HISTORY_RESOURCE_KINDS.length
      const hasCursor = normalized.includes('and "id" > ?')
      const cursor = hasCursor ? String(params[paramIndex++]) : null
      const limit = Number(params[paramIndex++])

      return rows
        .filter((row) => (
          row.tenant_id === tenantId
          && row.stripped_at === null
          && row.resource_kind !== null
          && kinds.has(row.resource_kind)
          && (cursor === null || row.id > cursor)
        ))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((row) => ({ id: row.id }))
    }

    if (normalized.startsWith('update "action_logs"')) {
      updateCount += 1
      if (options.failOnUpdateNumber && updateCount === options.failOnUpdateNumber) {
        throw new Error(`forced failure on batch ${updateCount}`)
      }
      const idSet = new Set(params.map(String))
      const updated: Array<{ id: string }> = []
      const now = new Date('2026-12-15T09:00:00.000Z')
      for (const row of rows) {
        if (idSet.has(row.id) && row.stripped_at === null) {
          row.command_payload = null
          row.undo_token = null
          row.stripped_at = now
          updated.push({ id: row.id })
        }
      }
      return updated
    }

    throw new Error(`Unexpected SQL in test fake: ${sql}`)
  }

  return { rows, statements, execute }
}

function makeRow(overrides: Partial<FakeRow> & { id: string }): FakeRow {
  return {
    tenant_id: 'tenant-1',
    resource_kind: 'auth.user',
    command_payload: { __redoInput: { password: 'fixture-only-secret' } },
    undo_token: `tok-${overrides.id}`,
    snapshot_before: { roles: ['admin'] },
    snapshot_after: { roles: ['admin'] },
    changes_json: { name: { from: 'A', to: 'B' } },
    context_json: { source: 'ui' },
    stripped_at: null,
    ...overrides,
  }
}

describe('stripCredentialHistory', () => {
  it('targets the exact closed six-kind credential resource list with default batch size 1000', () => {
    expect(CREDENTIAL_HISTORY_RESOURCE_KINDS).toEqual([
      'security.profile',
      'checkout.link',
      'checkout.template',
      'devices.user_device',
      'cart.cart_merge_log',
      'auth.user',
    ])
    expect(DEFAULT_CREDENTIAL_HISTORY_BATCH_SIZE).toBe(1000)
  })

  it('discovers distinct tenants including null, strips only the 6 kinds, preserves snapshots/changes/context, and leaves already-stripped rows untouched', async () => {
    const originalStrippedAt = new Date('2026-11-01T00:00:00.000Z')
    const store = createFakeStore([
      makeRow({ id: '0001', tenant_id: null, resource_kind: 'security.profile' }),
      makeRow({ id: '0002', tenant_id: 'tenant-1', resource_kind: 'checkout.link' }),
      makeRow({ id: '0003', tenant_id: 'tenant-1', resource_kind: 'checkout.template' }),
      makeRow({ id: '0004', tenant_id: 'tenant-1', resource_kind: 'devices.user_device' }),
      makeRow({ id: '0005', tenant_id: 'tenant-1', resource_kind: 'cart.cart_merge_log' }),
      makeRow({ id: '0006', tenant_id: 'tenant-2', resource_kind: 'auth.user' }),
      makeRow({ id: '0007', tenant_id: 'tenant-1', resource_kind: 'customers.person' }),
      makeRow({
        id: '0008',
        tenant_id: 'tenant-1',
        resource_kind: 'auth.user',
        command_payload: null,
        undo_token: null,
        stripped_at: originalStrippedAt,
      }),
    ])

    const result = await stripCredentialHistory(store.execute, { batchSize: 2 })

    expect(result).toEqual({
      tenantsProcessed: 3,
      batches: 4,
      stripped: 6,
    })

    const byId = new Map(store.rows.map((row) => [row.id, row]))
    for (const affectedId of ['0001', '0002', '0003', '0004', '0005', '0006']) {
      const row = byId.get(affectedId)!
      expect(row.command_payload).toBeNull()
      expect(row.undo_token).toBeNull()
      expect(row.stripped_at).toBeInstanceOf(Date)
      expect(row.snapshot_before).toEqual({ roles: ['admin'] })
      expect(row.snapshot_after).toEqual({ roles: ['admin'] })
      expect(row.changes_json).toEqual({ name: { from: 'A', to: 'B' } })
      expect(row.context_json).toEqual({ source: 'ui' })
    }

    // Unaffected resource kind untouched
    const unaffected = byId.get('0007')!
    expect(unaffected.stripped_at).toBeNull()
    expect(unaffected.undo_token).toBe('tok-0007')
    expect(unaffected.command_payload).not.toBeNull()

    // Already-stripped row keeps its original timestamp and was not updated
    const alreadyStripped = byId.get('0008')!
    expect(alreadyStripped.stripped_at).toBe(originalStrippedAt)

    // Verify emitted UPDATE SQL never clears snapshot_before, snapshot_after, changes_json, or context_json
    const updateStatements = store.statements.filter((stmt) => normalizeSql(stmt.sql).startsWith('update "action_logs"'))
    expect(updateStatements).toHaveLength(4)
    for (const stmt of updateStatements) {
      const sql = normalizeSql(stmt.sql)
      expect(sql).toContain('set "command_payload" = null, "undo_token" = null, "stripped_at" = now()')
      expect(sql).toContain('and "stripped_at" is null')
      expect(sql).not.toContain('snapshot_before')
      expect(sql).not.toContain('snapshot_after')
      expect(sql).not.toContain('changes_json')
      expect(sql).not.toContain('context_json')
    }
  })

  it('scopes strictly to options.tenantId without running tenant discovery or touching other tenants', async () => {
    const store = createFakeStore([
      makeRow({ id: '0001', tenant_id: 'tenant-target', resource_kind: 'checkout.link' }),
      makeRow({ id: '0002', tenant_id: 'tenant-other', resource_kind: 'checkout.link' }),
      makeRow({ id: '0003', tenant_id: null, resource_kind: 'auth.user' }),
    ])

    const result = await stripCredentialHistory(store.execute, { tenantId: 'tenant-target' })

    expect(result).toEqual({ tenantsProcessed: 1, batches: 1, stripped: 1 })
    expect(store.statements.some((s) => normalizeSql(s.sql).startsWith('select distinct'))).toBe(false)
    expect(store.rows.find((r) => r.id === '0001')?.stripped_at).toBeInstanceOf(Date)
    expect(store.rows.find((r) => r.id === '0002')?.stripped_at).toBeNull()
    expect(store.rows.find((r) => r.id === '0003')?.stripped_at).toBeNull()
  })

  it('supports explicit null tenantId scope for tenant-less rows only', async () => {
    const store = createFakeStore([
      makeRow({ id: '0001', tenant_id: null, resource_kind: 'security.profile' }),
      makeRow({ id: '0002', tenant_id: 'tenant-1', resource_kind: 'security.profile' }),
    ])

    const result = await stripCredentialHistory(store.execute, { tenantId: null })

    expect(result).toEqual({ tenantsProcessed: 1, batches: 1, stripped: 1 })
    expect(store.rows.find((r) => r.id === '0001')?.stripped_at).toBeInstanceOf(Date)
    expect(store.rows.find((r) => r.id === '0002')?.stripped_at).toBeNull()
  })

  it('resumes cleanly after a forced failure on batch 2 without re-updating batch 1 rows', async () => {
    const initial = [
      makeRow({ id: '0001', tenant_id: 'tenant-1', resource_kind: 'auth.user' }),
      makeRow({ id: '0002', tenant_id: 'tenant-1', resource_kind: 'auth.user' }),
      makeRow({ id: '0003', tenant_id: 'tenant-1', resource_kind: 'checkout.link' }),
      makeRow({ id: '0004', tenant_id: 'tenant-1', resource_kind: 'checkout.template' }),
      makeRow({ id: '0005', tenant_id: 'tenant-1', resource_kind: 'devices.user_device' }),
    ]

    const failingStore = createFakeStore(initial, { failOnUpdateNumber: 2 })
    await expect(
      stripCredentialHistory(failingStore.execute, { tenantId: 'tenant-1', batchSize: 2 }),
    ).rejects.toThrow('forced failure on batch 2')

    // Batch 1 committed before batch 2 failed
    expect(failingStore.rows.filter((r) => r.stripped_at !== null).map((r) => r.id)).toEqual(['0001', '0002'])

    // Resume on the same state with a healthy executor
    const resumeStore = createFakeStore(failingStore.rows)
    const resumed = await stripCredentialHistory(resumeStore.execute, { tenantId: 'tenant-1', batchSize: 2 })

    expect(resumed).toEqual({ tenantsProcessed: 1, batches: 2, stripped: 3 })
    expect(resumeStore.rows.every((r) => r.stripped_at !== null && r.command_payload === null && r.undo_token === null)).toBe(true)

    // Re-running after completion is a clean no-op
    const rerun = await stripCredentialHistory(resumeStore.execute, { tenantId: 'tenant-1', batchSize: 2 })
    expect(rerun).toEqual({ tenantsProcessed: 1, batches: 0, stripped: 0 })
  })

  it('adapts ? placeholders to positional $1..$n parameters in createPgCredentialHistoryExecutor', async () => {
    const query = jest.fn(async () => ({ rows: [{ id: 'row-1' }], rowCount: 1 }))
    const executor = createPgCredentialHistoryExecutor({ query })

    const res = await executor('select id from action_logs where tenant_id = ? and id > ? limit ?', ['t-1', '0001', 100])

    expect(res).toEqual({ rows: [{ id: 'row-1' }], rowCount: 1 })
    expect(query).toHaveBeenCalledWith(
      'select id from action_logs where tenant_id = $1 and id > $2 limit $3',
      ['t-1', '0001', 100],
    )
  })
})
