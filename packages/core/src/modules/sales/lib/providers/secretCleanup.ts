import { isDeepStrictEqual } from 'node:util'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { isRecord } from '@open-mercato/shared/lib/utils'
import {
  sanitizeMethodMetadata,
  sanitizeMethodSnapshot,
  sanitizeProviderAdjustmentMetadata,
  sanitizeSalesAuditPayload,
} from './sanitization'

export const DEFAULT_SECRET_CLEANUP_BATCH_SIZE = 500
const MAX_SECRET_CLEANUP_BATCH_SIZE = 5000

export type SecretCleanupSqlExecutor = (
  sql: string,
  params?: readonly unknown[],
) => Promise<unknown>

export type PgLikeQueryClient = {
  query<T = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>
}

export type SalesProviderSecretCleanupOptions = {
  batchSize?: number
  tenantId?: string
}

/**
 * Adapts a `pg.Client` (`$1, $2, ...` placeholders) to `SecretCleanupSqlExecutor`
 * (`?` placeholders, matching MikroORM `Migration.execute`).
 */
export function createPgSalesSecretCleanupExecutor(
  client: PgLikeQueryClient,
): SecretCleanupSqlExecutor {
  return async (sql: string, params: readonly unknown[] = []) => {
    let idx = 0
    const pgSql = sql.replace(/\?/g, () => `$${++idx}`)
    return client.query(pgSql, [...params])
  }
}

export type SalesProviderSecretCleanupResult = {
  paymentMethodsUpdated: number
  shippingMethodsUpdated: number
  ordersUpdated: number
  quotesUpdated: number
  orderAdjustmentsUpdated: number
  quoteAdjustmentsUpdated: number
  auditLogsUpdated: number
}

function normalizeBatchSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SECRET_CLEANUP_BATCH_SIZE
  return Math.min(Math.max(Math.trunc(raw), 1), MAX_SECRET_CLEANUP_BATCH_SIZE)
}

function extractRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result.filter((row): row is Record<string, unknown> => isRecord(row))
  }
  if (isRecord(result) && Array.isArray(result.rows)) {
    return result.rows.filter((row): row is Record<string, unknown> => isRecord(row))
  }
  return []
}

async function tableExists(execute: SecretCleanupSqlExecutor, tableName: string): Promise<boolean> {
  const rows = extractRows(await execute('select to_regclass(?) as reg', [tableName]))
  const reg = rows[0]?.reg
  return typeof reg === 'string' && reg.length > 0
}

async function columnExists(
  execute: SecretCleanupSqlExecutor,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  const rows = extractRows(
    await execute(
      `select 1 as found
       from information_schema.columns
       where table_schema = current_schema()
         and table_name = ?
         and column_name = ?
       limit 1`,
      [tableName, columnName],
    ),
  )
  return rows.length > 0
}

function serializeJsonb(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value)
}

async function cleanMethodTable(
  execute: SecretCleanupSqlExecutor,
  tableName: 'sales_payment_methods' | 'sales_shipping_methods',
  kind: 'payment' | 'shipping',
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (!(await tableExists(execute, tableName))) return 0
  let updated = 0
  let lastId: string | null = null

  for (;;) {
    const params: unknown[] = []
    const tenantSql = tenantId ? 'and "tenant_id" = ?' : ''
    if (tenantId) params.push(tenantId)
    const cursorSql = lastId ? 'and "id" > ?' : ''
    if (lastId) params.push(lastId)
    params.push(batchSize)

    const rows = extractRows(
      await execute(
        `select "id", "provider_key", "metadata"
         from "${tableName}"
         where "metadata" is not null
           and jsonb_typeof("metadata") = 'object'
           ${tenantSql}
           ${cursorSql}
         order by "id" asc
         limit ?`,
        params,
      ),
    )
    if (rows.length === 0) break

    for (const row of rows) {
      const id = String(row.id)
      const providerKey = typeof row.provider_key === 'string' ? row.provider_key : null
      const current = row.metadata
      const sanitized = sanitizeMethodMetadata(kind, providerKey, current)
      if (!isDeepStrictEqual(current, sanitized)) {
        await execute(
          `update "${tableName}"
           set "metadata" = ?::jsonb
           where "id" = ?`,
          [serializeJsonb(sanitized), id],
        )
        updated += 1
      }
      lastId = id
    }

    if (rows.length < batchSize) break
  }

  return updated
}

async function cleanDocumentSnapshotsTable(
  execute: SecretCleanupSqlExecutor,
  tableName: 'sales_orders' | 'sales_quotes',
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (!(await tableExists(execute, tableName))) return 0
  let updated = 0
  let lastId: string | null = null

  for (;;) {
    const params: unknown[] = []
    const tenantSql = tenantId ? 'and "tenant_id" = ?' : ''
    if (tenantId) params.push(tenantId)
    const cursorSql = lastId ? 'and "id" > ?' : ''
    if (lastId) params.push(lastId)
    params.push(batchSize)

    const rows = extractRows(
      await execute(
        `select "id", "payment_method_snapshot", "shipping_method_snapshot"
         from "${tableName}"
         where (
           ("payment_method_snapshot" is not null and jsonb_typeof("payment_method_snapshot") = 'object')
           or ("shipping_method_snapshot" is not null and jsonb_typeof("shipping_method_snapshot") = 'object')
         )
         ${tenantSql}
         ${cursorSql}
         order by "id" asc
         limit ?`,
        params,
      ),
    )
    if (rows.length === 0) break

    for (const row of rows) {
      const id = String(row.id)
      const currentPayment = row.payment_method_snapshot
      const currentShipping = row.shipping_method_snapshot
      const nextPayment = isRecord(currentPayment)
        ? sanitizeMethodSnapshot('payment', currentPayment)
        : currentPayment
      const nextShipping = isRecord(currentShipping)
        ? sanitizeMethodSnapshot('shipping', currentShipping)
        : currentShipping

      const paymentChanged = isRecord(currentPayment) && !isDeepStrictEqual(currentPayment, nextPayment)
      const shippingChanged = isRecord(currentShipping) && !isDeepStrictEqual(currentShipping, nextShipping)

      if (paymentChanged || shippingChanged) {
        const sets: string[] = []
        const updateParams: unknown[] = []
        if (paymentChanged) {
          sets.push('"payment_method_snapshot" = ?::jsonb')
          updateParams.push(serializeJsonb(nextPayment))
        }
        if (shippingChanged) {
          sets.push('"shipping_method_snapshot" = ?::jsonb')
          updateParams.push(serializeJsonb(nextShipping))
        }
        updateParams.push(id)
        await execute(
          `update "${tableName}"
           set ${sets.join(', ')}
           where "id" = ?`,
          updateParams,
        )
        updated += 1
      }
      lastId = id
    }

    if (rows.length < batchSize) break
  }

  return updated
}

async function cleanAdjustmentsTable(
  execute: SecretCleanupSqlExecutor,
  tableName: 'sales_order_adjustments' | 'sales_quote_adjustments',
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (!(await tableExists(execute, tableName))) return 0
  let updated = 0
  let lastId: string | null = null

  for (;;) {
    const params: unknown[] = []
    const tenantSql = tenantId ? 'and "tenant_id" = ?' : ''
    if (tenantId) params.push(tenantId)
    const cursorSql = lastId ? 'and "id" > ?' : ''
    if (lastId) params.push(lastId)
    params.push(batchSize)

    const rows = extractRows(
      await execute(
        `select "id", "calculator_key", "metadata"
         from "${tableName}"
         where "metadata" is not null
           and jsonb_typeof("metadata") = 'object'
           and ("calculator_key" like 'payment-provider:%' or "calculator_key" like 'shipping-provider:%')
           ${tenantSql}
           ${cursorSql}
         order by "id" asc
         limit ?`,
        params,
      ),
    )
    if (rows.length === 0) break

    for (const row of rows) {
      const id = String(row.id)
      const calculatorKey = typeof row.calculator_key === 'string' ? row.calculator_key : null
      const current = row.metadata
      const sanitized = sanitizeProviderAdjustmentMetadata(calculatorKey, current)
      if (!isDeepStrictEqual(current, sanitized)) {
        await execute(
          `update "${tableName}"
           set "metadata" = ?::jsonb
           where "id" = ?`,
          [serializeJsonb(sanitized), id],
        )
        updated += 1
      }
      lastId = id
    }

    if (rows.length < batchSize) break
  }

  return updated
}

function sanitizeAuditJsonColumn(
  resourceKind: string,
  value: unknown,
  options: { isChanges?: boolean; nullIfEncrypted: boolean; providerKeys?: readonly string[] },
): { value: unknown; changed: boolean; encryptedCleared: boolean } {
  if (value === null || value === undefined) {
    return { value: null, changed: false, encryptedCleared: false }
  }
  if (typeof value === 'string') {
    if (options.nullIfEncrypted && looksLikeEncryptedPayload(value)) {
      return { value: null, changed: true, encryptedCleared: true }
    }
    return { value, changed: false, encryptedCleared: false }
  }
  if (!isRecord(value)) {
    return { value, changed: false, encryptedCleared: false }
  }
  const sanitized = sanitizeSalesAuditPayload(resourceKind, value, {
    isChanges: options.isChanges,
    providerKeys: options.providerKeys,
  })
  return {
    value: sanitized,
    changed: !isDeepStrictEqual(value, sanitized),
    encryptedCleared: false,
  }
}

function collectRowProviderKeys(row: Record<string, unknown>): string[] {
  const keys = new Set<string>()
  for (const candidate of [row.snapshot_after, row.snapshot_before, row.changes_json]) {
    if (!isRecord(candidate)) continue
    for (const field of [candidate.providerKey, candidate.provider_key]) {
      if (typeof field === 'string' && field.trim().length > 0) {
        keys.add(field.trim())
      } else if (isRecord(field)) {
        if (typeof field.from === 'string' && field.from.trim().length > 0) keys.add(field.from.trim())
        if (typeof field.to === 'string' && field.to.trim().length > 0) keys.add(field.to.trim())
      }
    }
  }
  return [...keys]
}

async function cleanActionLogs(
  execute: SecretCleanupSqlExecutor,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (!(await tableExists(execute, 'action_logs'))) return 0
  const hasStrippedAt = await columnExists(execute, 'action_logs', 'stripped_at')
  let updated = 0

  // 1. Payment & shipping method audit entries (both plaintext and encrypted-at-rest).
  let lastMethodLogId: string | null = null
  for (;;) {
    const params: unknown[] = []
    const tenantSql = tenantId ? 'and "tenant_id" = ?' : ''
    if (tenantId) params.push(tenantId)
    const cursorSql = lastMethodLogId ? 'and "id" > ?' : ''
    if (lastMethodLogId) params.push(lastMethodLogId)
    params.push(batchSize)

    const rows = extractRows(
      await execute(
        `select "id", "resource_kind", "snapshot_before", "snapshot_after", "changes_json", "command_payload", "undo_token"
         from "action_logs"
         where "resource_kind" in ('sales.payment-method', 'sales.shipping-method')
           and (
             "snapshot_before" is not null
             or "snapshot_after" is not null
             or "changes_json" is not null
             or "command_payload" is not null
           )
           ${tenantSql}
           ${cursorSql}
         order by "id" asc
         limit ?`,
        params,
      ),
    )
    if (rows.length === 0) break

    for (const row of rows) {
      const id = String(row.id)
      const resourceKind = String(row.resource_kind)
      const providerKeys = collectRowProviderKeys(row)
      const before = sanitizeAuditJsonColumn(resourceKind, row.snapshot_before, { nullIfEncrypted: true, providerKeys })
      const after = sanitizeAuditJsonColumn(resourceKind, row.snapshot_after, { nullIfEncrypted: true, providerKeys })
      const changes = sanitizeAuditJsonColumn(resourceKind, row.changes_json, {
        isChanges: true,
        nullIfEncrypted: true,
        providerKeys,
      })
      const payload = sanitizeAuditJsonColumn(resourceKind, row.command_payload, { nullIfEncrypted: true, providerKeys })
      const anyEncryptedCleared =
        before.encryptedCleared || after.encryptedCleared || changes.encryptedCleared || payload.encryptedCleared
      const anyChanged = before.changed || after.changed || changes.changed || payload.changed

      if (anyChanged) {
        const sets: string[] = []
        const updateParams: unknown[] = []
        if (before.changed) {
          sets.push('"snapshot_before" = ?::jsonb')
          updateParams.push(serializeJsonb(before.value))
        }
        if (after.changed) {
          sets.push('"snapshot_after" = ?::jsonb')
          updateParams.push(serializeJsonb(after.value))
        }
        if (changes.changed) {
          sets.push('"changes_json" = ?::jsonb')
          updateParams.push(serializeJsonb(changes.value))
        }
        if (payload.changed) {
          sets.push('"command_payload" = ?::jsonb')
          updateParams.push(serializeJsonb(payload.value))
        }
        if (anyEncryptedCleared) {
          sets.push('"undo_token" = null')
          if (hasStrippedAt) {
            sets.push('"stripped_at" = coalesce("stripped_at", now())')
          }
        }
        updateParams.push(id)
        await execute(
          `update "action_logs"
           set ${sets.join(', ')}
           where "id" = ?`,
          updateParams,
        )
        updated += 1
      }
      lastMethodLogId = id
    }

    if (rows.length < batchSize) break
  }

  // 2. Order & quote audit entries (plaintext JSONB objects only; encrypted order/quote history
  //    is preserved intact and redacted on read via `actionLogRedaction.ts`).
  let lastDocLogId: string | null = null
  for (;;) {
    const params: unknown[] = []
    const tenantSql = tenantId ? 'and "tenant_id" = ?' : ''
    if (tenantId) params.push(tenantId)
    const cursorSql = lastDocLogId ? 'and "id" > ?' : ''
    if (lastDocLogId) params.push(lastDocLogId)
    params.push(batchSize)

    const rows = extractRows(
      await execute(
        `select "id", "resource_kind", "snapshot_before", "snapshot_after", "changes_json", "command_payload"
         from "action_logs"
         where "resource_kind" in ('sales.order', 'sales.quote')
           and (
             ("snapshot_before" is not null and jsonb_typeof("snapshot_before") = 'object')
             or ("snapshot_after" is not null and jsonb_typeof("snapshot_after") = 'object')
             or ("changes_json" is not null and jsonb_typeof("changes_json") = 'object')
             or ("command_payload" is not null and jsonb_typeof("command_payload") = 'object')
           )
           ${tenantSql}
           ${cursorSql}
         order by "id" asc
         limit ?`,
        params,
      ),
    )
    if (rows.length === 0) break

    for (const row of rows) {
      const id = String(row.id)
      const resourceKind = String(row.resource_kind)
      const before = sanitizeAuditJsonColumn(resourceKind, row.snapshot_before, { nullIfEncrypted: false })
      const after = sanitizeAuditJsonColumn(resourceKind, row.snapshot_after, { nullIfEncrypted: false })
      const changes = sanitizeAuditJsonColumn(resourceKind, row.changes_json, {
        isChanges: true,
        nullIfEncrypted: false,
      })
      const payload = sanitizeAuditJsonColumn(resourceKind, row.command_payload, { nullIfEncrypted: false })

      if (before.changed || after.changed || changes.changed || payload.changed) {
        const sets: string[] = []
        const updateParams: unknown[] = []
        if (before.changed) {
          sets.push('"snapshot_before" = ?::jsonb')
          updateParams.push(serializeJsonb(before.value))
        }
        if (after.changed) {
          sets.push('"snapshot_after" = ?::jsonb')
          updateParams.push(serializeJsonb(after.value))
        }
        if (changes.changed) {
          sets.push('"changes_json" = ?::jsonb')
          updateParams.push(serializeJsonb(changes.value))
        }
        if (payload.changed) {
          sets.push('"command_payload" = ?::jsonb')
          updateParams.push(serializeJsonb(payload.value))
        }
        updateParams.push(id)
        await execute(
          `update "action_logs"
           set ${sets.join(', ')}
           where "id" = ?`,
          updateParams,
        )
        updated += 1
      }
      lastDocLogId = id
    }

    if (rows.length < batchSize) break
  }

  return updated
}

/**
 * Idempotently strips stored payment/shipping provider secrets from sales
 * methods, order/quote snapshots, provider adjustment metadata, and action logs.
 *
 * Plaintext JSONB records are surgically sanitized in place, preserving all
 * non-secret fee and display settings. Legacy encrypted `action_logs` payloads
 * for `sales.payment-method` / `sales.shipping-method` are cleared so secrets
 * cannot be replayed or recovered; encrypted `sales_orders`/`sales_quotes`
 * snapshots and document audit logs are preserved and redacted on read.
 */
export async function stripSalesProviderSecrets(
  execute: SecretCleanupSqlExecutor,
  options: SalesProviderSecretCleanupOptions = {},
): Promise<SalesProviderSecretCleanupResult> {
  const batchSize = normalizeBatchSize(options.batchSize)
  const tenantId = options.tenantId
  const paymentMethodsUpdated = await cleanMethodTable(
    execute,
    'sales_payment_methods',
    'payment',
    batchSize,
    tenantId,
  )
  const shippingMethodsUpdated = await cleanMethodTable(
    execute,
    'sales_shipping_methods',
    'shipping',
    batchSize,
    tenantId,
  )
  const ordersUpdated = await cleanDocumentSnapshotsTable(execute, 'sales_orders', batchSize, tenantId)
  const quotesUpdated = await cleanDocumentSnapshotsTable(execute, 'sales_quotes', batchSize, tenantId)
  const orderAdjustmentsUpdated = await cleanAdjustmentsTable(
    execute,
    'sales_order_adjustments',
    batchSize,
    tenantId,
  )
  const quoteAdjustmentsUpdated = await cleanAdjustmentsTable(
    execute,
    'sales_quote_adjustments',
    batchSize,
    tenantId,
  )
  const auditLogsUpdated = await cleanActionLogs(execute, batchSize, tenantId)

  return {
    paymentMethodsUpdated,
    shippingMethodsUpdated,
    ordersUpdated,
    quotesUpdated,
    orderAdjustmentsUpdated,
    quoteAdjustmentsUpdated,
    auditLogsUpdated,
  }
}
