/** @jest-environment node */

import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import {
  createPgSalesSecretCleanupExecutor,
  stripSalesProviderSecrets,
  type SecretCleanupSqlExecutor,
} from '../../lib/providers/secretCleanup'
import { Migration20261224120000_sales_strip_provider_secrets } from '../Migration20261224120000_sales_strip_provider_secrets'

const FAKE_SECRET_KEY = 'sk_test_fake_migration_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_migration_13924'
const FAKE_SHIPPING_TOKEN = 'ship_tok_fake_migration_13924'
const FAKE_ENCRYPTED_BLOB = encryptWithAesGcm(
  JSON.stringify({ secretKey: FAKE_SECRET_KEY }),
  generateDek(),
).raw

type FakeDbState = {
  tables: Set<string>
  hasStrippedAt: boolean
  sales_payment_methods: Array<{ id: string; tenant_id: string; provider_key: string | null; metadata: unknown }>
  sales_shipping_methods: Array<{ id: string; tenant_id: string; provider_key: string | null; metadata: unknown }>
  sales_orders: Array<{ id: string; tenant_id: string; payment_method_snapshot: unknown; shipping_method_snapshot: unknown }>
  sales_quotes: Array<{ id: string; tenant_id: string; payment_method_snapshot: unknown; shipping_method_snapshot: unknown }>
  sales_order_adjustments: Array<{ id: string; tenant_id: string; calculator_key: string | null; metadata: unknown }>
  sales_quote_adjustments: Array<{ id: string; tenant_id: string; calculator_key: string | null; metadata: unknown }>
  action_logs: Array<{
    id: string
    tenant_id: string
    resource_kind: string
    snapshot_before: unknown
    snapshot_after: unknown
    changes_json: unknown
    command_payload: unknown
    undo_token: string | null
    stripped_at?: string | null
  }>
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function parseJsonParam(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return JSON.parse(raw)
  return raw
}

function createFakeExecutor(state: FakeDbState): SecretCleanupSqlExecutor {
  return async (sql: string, params: readonly unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()

    if (normalized.startsWith('select to_regclass(?)')) {
      const table = String(params[0])
      return [{ reg: state.tables.has(table) ? table : null }]
    }

    if (normalized.includes('from information_schema.columns')) {
      const table = String(params[0])
      const col = String(params[1])
      if (table === 'action_logs' && col === 'stripped_at' && state.hasStrippedAt) {
        return [{ found: 1 }]
      }
      return []
    }

    // Parse optional tenant_id, cursor id, and limit from SELECT params
    const applySelectFilters = <T extends { id: string; tenant_id: string }>(
      rows: T[],
      hasTenant: boolean,
      hasCursor: boolean,
    ): T[] => {
      let idx = 0
      const tenantFilter = hasTenant ? String(params[idx++]) : null
      const cursorId = hasCursor ? String(params[idx++]) : null
      const limit = Number(params[idx++])
      return rows
        .filter((r) => (!tenantFilter || r.tenant_id === tenantFilter) && (!cursorId || r.id > cursorId))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit)
    }

    const hasTenant = normalized.includes('and "tenant_id" = ?')
    const hasCursor = normalized.includes('and "id" > ?')

    if (normalized.startsWith('select "id", "provider_key", "metadata" from "sales_payment_methods"')) {
      return applySelectFilters(
        state.sales_payment_methods.filter((r) => isPlainObj(r.metadata)),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "provider_key", "metadata" from "sales_shipping_methods"')) {
      return applySelectFilters(
        state.sales_shipping_methods.filter((r) => isPlainObj(r.metadata)),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "payment_method_snapshot", "shipping_method_snapshot" from "sales_orders"')) {
      return applySelectFilters(
        state.sales_orders.filter(
          (r) => isPlainObj(r.payment_method_snapshot) || isPlainObj(r.shipping_method_snapshot),
        ),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "payment_method_snapshot", "shipping_method_snapshot" from "sales_quotes"')) {
      return applySelectFilters(
        state.sales_quotes.filter(
          (r) => isPlainObj(r.payment_method_snapshot) || isPlainObj(r.shipping_method_snapshot),
        ),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "calculator_key", "metadata" from "sales_order_adjustments"')) {
      return applySelectFilters(
        state.sales_order_adjustments.filter(
          (r) =>
            isPlainObj(r.metadata) &&
            typeof r.calculator_key === 'string' &&
            (r.calculator_key.startsWith('payment-provider:') || r.calculator_key.startsWith('shipping-provider:')),
        ),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "calculator_key", "metadata" from "sales_quote_adjustments"')) {
      return applySelectFilters(
        state.sales_quote_adjustments.filter(
          (r) =>
            isPlainObj(r.metadata) &&
            typeof r.calculator_key === 'string' &&
            (r.calculator_key.startsWith('payment-provider:') || r.calculator_key.startsWith('shipping-provider:')),
        ),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "resource_kind", "snapshot_before"') && normalized.includes("('sales.payment-method', 'sales.shipping-method')")) {
      return applySelectFilters(
        state.action_logs.filter(
          (r) =>
            (r.resource_kind === 'sales.payment-method' || r.resource_kind === 'sales.shipping-method') &&
            (r.snapshot_before !== null ||
              r.snapshot_after !== null ||
              r.changes_json !== null ||
              r.command_payload !== null),
        ),
        hasTenant,
        hasCursor,
      )
    }
    if (normalized.startsWith('select "id", "resource_kind", "snapshot_before"') && normalized.includes("('sales.order', 'sales.quote')")) {
      return applySelectFilters(
        state.action_logs.filter(
          (r) =>
            (r.resource_kind === 'sales.order' || r.resource_kind === 'sales.quote') &&
            (isPlainObj(r.snapshot_before) ||
              isPlainObj(r.snapshot_after) ||
              isPlainObj(r.changes_json) ||
              isPlainObj(r.command_payload)),
        ),
        hasTenant,
        hasCursor,
      )
    }

    if (normalized.startsWith('update "')) {
      const tableMatch = normalized.match(/^update "([^"]+)" set (.+) where "id" = \?$/)
      if (!tableMatch) throw new Error(`Unsupported update SQL: ${sql}`)
      const [, table, setClause] = tableMatch
      const id = String(params[params.length - 1])
      const rows = state[table as keyof Omit<FakeDbState, 'tables' | 'hasStrippedAt'>] as Array<Record<string, unknown>>
      const row = rows.find((r) => r.id === id)
      if (!row) return []

      let pIdx = 0
      // Split SET assignments on top-level commas (outside nested function parens like coalesce("stripped_at", now()))
      const assignments: string[] = []
      let current = ''
      let depth = 0
      for (const ch of setClause) {
        if (ch === '(') depth += 1
        else if (ch === ')') depth -= 1
        if (ch === ',' && depth === 0) {
          assignments.push(current.trim())
          current = ''
        } else {
          current += ch
        }
      }
      if (current.trim()) assignments.push(current.trim())
      for (const assignment of assignments) {
        if (assignment.startsWith('"undo_token" = null')) {
          row.undo_token = null
        } else if (assignment.startsWith('"stripped_at" =')) {
          row.stripped_at = row.stripped_at ?? '2026-12-24T00:00:00.000Z'
        } else {
          const colMatch = assignment.match(/^"([^"]+)" = \?::jsonb$/)
          if (!colMatch) throw new Error(`Unsupported assignment: ${assignment}`)
          row[colMatch[1]] = parseJsonParam(params[pIdx++])
        }
      }
      return []
    }

    throw new Error(`Unexpected SQL in fake executor: ${sql}`)
  }
}

function buildState(): FakeDbState {
  return {
    tables: new Set([
      'sales_payment_methods',
      'sales_shipping_methods',
      'sales_orders',
      'sales_quotes',
      'sales_order_adjustments',
      'sales_quote_adjustments',
      'action_logs',
    ]),
    hasStrippedAt: true,
    sales_payment_methods: [
      {
        id: '0001',
        tenant_id: 'tenant-a',
        provider_key: 'stripe',
        metadata: {
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            webhookSecret: FAKE_WEBHOOK_SECRET,
            applicationFeePercent: 2.9,
            applicationFeeFlat: '0.30',
          },
          badge: 'Card',
        },
      },
      {
        id: '0002',
        tenant_id: 'tenant-b',
        provider_key: 'stripe',
        metadata: {
          providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 1.5 },
        },
      },
    ],
    sales_shipping_methods: [
      {
        id: '0010',
        tenant_id: 'tenant-a',
        provider_key: 'flat-rate',
        metadata: {
          providerSettings: { apiToken: FAKE_SHIPPING_TOKEN, applyBaseRate: true },
        },
      },
    ],
    sales_orders: [
      {
        id: '0020',
        tenant_id: 'tenant-a',
        payment_method_snapshot: {
          id: '0001',
          code: 'stripe',
          providerKey: 'stripe',
          metadata: {
            providerSettings: {
              secretKey: FAKE_SECRET_KEY,
              applicationFeePercent: 2.9,
            },
          },
        },
        shipping_method_snapshot: {
          id: '0010',
          code: 'flat',
          providerKey: 'flat-rate',
          providerSettings: { apiToken: FAKE_SHIPPING_TOKEN, applyBaseRate: true },
        },
      },
      {
        id: '0021',
        tenant_id: 'tenant-a',
        payment_method_snapshot: FAKE_ENCRYPTED_BLOB,
        shipping_method_snapshot: null,
      },
    ],
    sales_quotes: [
      {
        id: '0030',
        tenant_id: 'tenant-a',
        payment_method_snapshot: {
          id: '0001',
          providerKey: 'stripe',
          metadata: { providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 } },
        },
        shipping_method_snapshot: null,
      },
    ],
    sales_order_adjustments: [
      {
        id: '0040',
        tenant_id: 'tenant-a',
        calculator_key: 'payment-provider:stripe',
        metadata: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 },
      },
      {
        id: '0041',
        tenant_id: 'tenant-a',
        calculator_key: 'custom-promo',
        metadata: { couponToken: 'KEEP_ME' },
      },
    ],
    sales_quote_adjustments: [
      {
        id: '0050',
        tenant_id: 'tenant-a',
        calculator_key: 'payment-provider:stripe',
        metadata: { webhookSecret: FAKE_WEBHOOK_SECRET, applicationFeeFlat: '0.30' },
      },
    ],
    action_logs: [
      {
        id: '0060',
        tenant_id: 'tenant-a',
        resource_kind: 'sales.payment-method',
        snapshot_before: null,
        snapshot_after: {
          providerKey: 'stripe',
          providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 },
        },
        changes_json: {
          providerSettings: {
            from: null,
            to: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 },
          },
        },
        command_payload: {
          __redoInput: { providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 } },
        },
        undo_token: 'undo-plain',
        stripped_at: null,
      },
      {
        id: '0061',
        tenant_id: 'tenant-a',
        resource_kind: 'sales.payment-method',
        snapshot_before: null,
        snapshot_after: FAKE_ENCRYPTED_BLOB,
        changes_json: FAKE_ENCRYPTED_BLOB,
        command_payload: FAKE_ENCRYPTED_BLOB,
        undo_token: 'undo-enc',
        stripped_at: null,
      },
      {
        id: '0062',
        tenant_id: 'tenant-a',
        resource_kind: 'sales.order',
        snapshot_before: null,
        snapshot_after: {
          order: {
            paymentMethodSnapshot: {
              id: '0001',
              providerKey: 'stripe',
              metadata: { providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 } },
            },
          },
        },
        changes_json: null,
        command_payload: null,
        undo_token: 'undo-order',
        stripped_at: null,
      },
      {
        id: '0063',
        tenant_id: 'tenant-a',
        resource_kind: 'sales.order',
        snapshot_before: null,
        snapshot_after: FAKE_ENCRYPTED_BLOB,
        changes_json: null,
        command_payload: null,
        undo_token: 'undo-order-enc',
        stripped_at: null,
      },
      {
        id: '0064',
        tenant_id: 'tenant-a',
        resource_kind: 'customers.person',
        snapshot_before: null,
        snapshot_after: { note: 'unrelated', token: 'keep-unrelated' },
        changes_json: null,
        command_payload: null,
        undo_token: 'undo-other',
        stripped_at: null,
      },
    ],
  }
}

describe('Migration20261224120000_sales_strip_provider_secrets (#13924)', () => {
  it('cleans all 7 tables in batches, preserves non-secret settings and encrypted order snapshots, and is strictly idempotent', async () => {
    const state = buildState()
    const executor = createFakeExecutor(state)

    const first = await stripSalesProviderSecrets(executor, { batchSize: 1 })
    expect(first).toEqual({
      paymentMethodsUpdated: 2,
      shippingMethodsUpdated: 1,
      ordersUpdated: 1,
      quotesUpdated: 1,
      orderAdjustmentsUpdated: 1,
      quoteAdjustmentsUpdated: 1,
      auditLogsUpdated: 3,
    })

    // Non-secret settings preserved, all secrets gone from plaintext records
    expect(state.sales_payment_methods[0].metadata).toEqual({
      badge: 'Card',
      providerSettings: { applicationFeePercent: 2.9, applicationFeeFlat: '0.30' },
    })
    expect(state.sales_shipping_methods[0].metadata).toEqual({
      providerSettings: { applyBaseRate: true },
    })
    expect(state.sales_orders[0].payment_method_snapshot).toEqual({
      id: '0001',
      code: 'stripe',
      providerKey: 'stripe',
      providerSettings: { applicationFeePercent: 2.9 },
    })
    expect(state.sales_orders[0].shipping_method_snapshot).toEqual({
      id: '0010',
      code: 'flat',
      providerKey: 'flat-rate',
      providerSettings: { applyBaseRate: true },
    })
    // Encrypted order snapshot is preserved intact (redacted on read)
    expect(state.sales_orders[1].payment_method_snapshot).toBe(FAKE_ENCRYPTED_BLOB)
    // Non-provider adjustment preserved
    expect(state.sales_order_adjustments[1].metadata).toEqual({ couponToken: 'KEEP_ME' })
    // Plaintext method audit log scrubbed in place, undo token kept
    expect(state.action_logs[0].snapshot_after).toEqual({
      providerKey: 'stripe',
      providerSettings: { applicationFeePercent: 2.9 },
    })
    expect(state.action_logs[0].undo_token).toBe('undo-plain')
    // Encrypted method audit log cleared + undo_token null + stripped_at stamped
    expect(state.action_logs[1].snapshot_after).toBeNull()
    expect(state.action_logs[1].changes_json).toBeNull()
    expect(state.action_logs[1].command_payload).toBeNull()
    expect(state.action_logs[1].undo_token).toBeNull()
    expect(state.action_logs[1].stripped_at).not.toBeNull()
    // Encrypted order audit log preserved intact
    expect(state.action_logs[3].snapshot_after).toBe(FAKE_ENCRYPTED_BLOB)
    // Unrelated resource kind untouched
    expect(state.action_logs[4].snapshot_after).toEqual({ note: 'unrelated', token: 'keep-unrelated' })

    // Second pass is a complete no-op (strictly idempotent)
    const second = await stripSalesProviderSecrets(executor, { batchSize: 1 })
    expect(second).toEqual({
      paymentMethodsUpdated: 0,
      shippingMethodsUpdated: 0,
      ordersUpdated: 0,
      quotesUpdated: 0,
      orderAdjustmentsUpdated: 0,
      quoteAdjustmentsUpdated: 0,
      auditLogsUpdated: 0,
    })
  })

  it('supports backport schemas without action_logs.stripped_at or missing action_logs table', async () => {
    const state = buildState()
    state.hasStrippedAt = false
    const result = await stripSalesProviderSecrets(createFakeExecutor(state))
    expect(result.auditLogsUpdated).toBe(3)
    expect(state.action_logs[1].snapshot_after).toBeNull()
    expect(state.action_logs[1].stripped_at).toBeNull()

    const stateNoAudit = buildState()
    stateNoAudit.tables.delete('action_logs')
    const resNoAudit = await stripSalesProviderSecrets(createFakeExecutor(stateNoAudit))
    expect(resNoAudit.auditLogsUpdated).toBe(0)
  })

  it('scopes updates to options.tenantId when provided', async () => {
    const state = buildState()
    const res = await stripSalesProviderSecrets(createFakeExecutor(state), { tenantId: 'tenant-a' })
    expect(res.paymentMethodsUpdated).toBe(1)
    expect(JSON.stringify(state.sales_payment_methods[0].metadata)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(state.sales_payment_methods[1].metadata)).toContain(FAKE_SECRET_KEY)
  })

  it('Migration class runs non-transactionally and invokes cleanup through this.execute', async () => {
    const state = buildState()
    const executor = createFakeExecutor(state)
    const migration = Object.create(Migration20261224120000_sales_strip_provider_secrets.prototype)
    migration.execute = jest.fn((sql: string, params?: unknown[]) => executor(sql, params))

    expect(migration.isTransactional()).toBe(false)
    await migration.up()
    expect(migration.execute).toHaveBeenCalled()
    expect(JSON.stringify(state.sales_payment_methods)).not.toContain(FAKE_SECRET_KEY)
  })

  it('createPgSalesSecretCleanupExecutor converts ? placeholders to positional $N parameters', async () => {
    const query = jest.fn(async () => ({ rows: [{ reg: 'sales_payment_methods' }], rowCount: 1 }))
    const exec = createPgSalesSecretCleanupExecutor({ query })
    await exec('select * from t where a = ? and b = ?', ['x', 'y'])
    expect(query).toHaveBeenCalledWith('select * from t where a = $1 and b = $2', ['x', 'y'])
  })
})
