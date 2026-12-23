import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { SeedScope, SqlRow, SqlValue } from './types'

export type RowEncryptorOptions = {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  tableColumns?: Map<string, Set<string>> | null
}

export type RowEncryptor = {
  encryptRows: (entityId: string, table: string, rows: SqlRow[]) => Promise<SqlRow[]>
  droppedColumns: () => string[]
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

function toSqlValue(value: unknown): SqlValue {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return JSON.stringify(value)
}

function readScope(row: SqlRow): { tenantId: string | null; organizationId: string | null } {
  const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : null
  const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
  return { tenantId, organizationId }
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  const dropped = new Set<string>()
  const entityHasEncryptedFieldsCache = new Map<string, boolean>()

  const normalizeRow = (table: string, payload: Record<string, unknown>): SqlRow => {
    const columns = options.tableColumns?.get(table) ?? null
    const row: SqlRow = {}
    for (const [key, value] of Object.entries(payload)) {
      const column = toSnakeCase(key)
      if (columns && !columns.has(column)) {
        dropped.add(`${table}.${column}`)
        continue
      }
      row[column] = toSqlValue(value)
    }
    return row
  }

  const hasEncryptedFields = async (
    service: TenantDataEncryptionService,
    entityId: string,
    tenantId: string | null,
    organizationId: string | null,
  ): Promise<boolean> => {
    if (typeof service.getEncryptedFieldNames !== 'function') return true
    const cacheKey = `${entityId}|${tenantId ?? ''}|${organizationId ?? ''}`
    const cached = entityHasEncryptedFieldsCache.get(cacheKey)
    if (cached !== undefined) return cached
    const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, {
      ignoreRuntimeHealth: true,
      em: options.em,
    })
    const result = fields.length > 0
    entityHasEncryptedFieldsCache.set(cacheKey, result)
    return result
  }

  const encryptRows = async (entityId: string, table: string, rows: SqlRow[]): Promise<SqlRow[]> => {
    if (!rows.length || !isTenantDataEncryptionEnabled()) return rows
    const service = options.service
    if (!service) {
      throw new Error('[seed-perf] tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }
    const firstScope = readScope(rows[0])
    if (!(await hasEncryptedFields(service, entityId, firstScope.tenantId, firstScope.organizationId))) {
      return rows
    }
    const output: SqlRow[] = []
    for (const row of rows) {
      const { tenantId, organizationId } = readScope(row)
      const encrypted = await service.encryptEntityPayload(entityId, { ...row }, tenantId, organizationId, { em: options.em })
      output.push(normalizeRow(table, encrypted))
    }
    return output
  }

  return {
    encryptRows,
    droppedColumns: () => Array.from(dropped).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  }
}
