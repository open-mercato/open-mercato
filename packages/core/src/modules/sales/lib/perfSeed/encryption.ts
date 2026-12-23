import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { SeedScope, SqlRow, SqlValue } from './types'

export type RowEncryptorOptions = {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  tableColumns?: Map<string, Set<string>> | null
  jsonbColumns?: Map<string, Set<string>> | null
}

export type RowEncryptor = {
  encryptRows: (entityId: string, table: string, rows: SqlRow[]) => Promise<SqlRow[]>
  droppedColumns: () => string[]
}

const DEFAULT_JSONB_COLUMNS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  sales_orders: new Set([
    'customer_snapshot',
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'address_custom_values',
    'tax_info',
    'shipping_method_snapshot',
    'delivery_window_snapshot',
    'payment_method_snapshot',
    'totals_snapshot',
    'metadata',
  ]),
  sales_quotes: new Set([
    'customer_snapshot',
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'address_custom_values',
    'tax_info',
    'shipping_method_snapshot',
    'delivery_window_snapshot',
    'payment_method_snapshot',
    'totals_snapshot',
    'metadata',
    'approval_requirement',
  ]),
  sales_document_addresses: new Set(['custom_values']),
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

function toSqlValue(value: unknown, encodeJsonString: boolean): SqlValue {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  if (typeof value === 'string') return encodeJsonString ? JSON.stringify(value) : value
  if (typeof value === 'number' || typeof value === 'boolean') return value
  return JSON.stringify(value)
}

function readScope(row: SqlRow): { tenantId: string | null; organizationId: string | null } {
  const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : null
  const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
  return { tenantId, organizationId }
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  const dropped = new Set<string>()
  const encryptedColumnsCache = new Map<string, string[]>()

  const resolveJsonbColumns = (table: string): ReadonlySet<string> | null =>
    options.jsonbColumns?.get(table) ?? DEFAULT_JSONB_COLUMNS_BY_TABLE[table] ?? null

  const normalizeRow = (
    table: string,
    payload: Record<string, unknown>,
    encryptedColumns: ReadonlySet<string>,
  ): SqlRow => {
    const columns = options.tableColumns?.get(table) ?? null
    const jsonbColumns = resolveJsonbColumns(table)
    const row: SqlRow = {}
    for (const [key, value] of Object.entries(payload)) {
      const column = toSnakeCase(key)
      if (columns && !columns.has(column)) {
        dropped.add(`${table}.${column}`)
        continue
      }
      const isEncryptedJsonb = encryptedColumns.has(column) && Boolean(jsonbColumns?.has(column))
      row[column] = toSqlValue(value, isEncryptedJsonb)
    }
    return row
  }

  const loadEncryptedColumns = async (
    service: TenantDataEncryptionService,
    entityId: string,
    tenantId: string | null,
    organizationId: string | null,
  ): Promise<string[] | null> => {
    if (typeof service.getEncryptedFieldNames !== 'function') return null
    const cacheKey = `${entityId}|${tenantId ?? ''}|${organizationId ?? ''}`
    const cached = encryptedColumnsCache.get(cacheKey)
    if (cached !== undefined) return cached
    const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, {
      ignoreRuntimeHealth: true,
      em: options.em,
    })
    const normalized = fields.map(toSnakeCase)
    encryptedColumnsCache.set(cacheKey, normalized)
    return normalized
  }

  const encryptRows = async (entityId: string, table: string, rows: SqlRow[]): Promise<SqlRow[]> => {
    if (!rows.length || !isTenantDataEncryptionEnabled()) return rows
    const service = options.service
    if (!service) {
      throw new Error('[sales:seed-perf] tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }
    const firstScope = readScope(rows[0])
    const firstColumns = await loadEncryptedColumns(service, entityId, firstScope.tenantId, firstScope.organizationId)
    if (firstColumns && firstColumns.length === 0) return rows

    const output: SqlRow[] = []
    for (const row of rows) {
      const { tenantId, organizationId } = readScope(row)
      const columns = await loadEncryptedColumns(service, entityId, tenantId, organizationId)
      if (columns && columns.length === 0) {
        output.push(row)
        continue
      }
      const encrypted = await service.encryptEntityPayload(entityId, { ...row }, tenantId, organizationId, {
        em: options.em,
      })
      const encryptedSet = new Set(columns ?? [])
      const stored = normalizeRow(table, encrypted, encryptedSet)
      for (const column of columns ?? []) {
        const plaintext = row[column]
        if (plaintext == null || plaintext === '') continue
        const rawEncrypted = encrypted[column]
        if (rawEncrypted == null || rawEncrypted === plaintext || stored[column] == null || stored[column] === plaintext) {
          throw new Error(`[internal] Tenant encryption did not seal ${table}.${column}`)
        }
      }
      output.push(stored)
    }
    return output
  }

  return {
    encryptRows,
    droppedColumns: () => Array.from(dropped).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  }
}
