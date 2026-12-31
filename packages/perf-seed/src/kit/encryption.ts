import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { encryptCustomFieldValue, resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  CustomFieldDefIndex,
  CustomFieldDefInfo,
  CustomFieldDraft,
  CustomFieldValueColumn,
  SeedScope,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
} from './types'

export type CustomFieldEncryptHookInput = {
  draft: CustomFieldDraft
  definition: CustomFieldDefInfo | null
  tenantId: string
  service: TenantDataEncryptionService | null
  dekCache: Map<string | null, string | null>
}

export type CustomFieldBuilderHookContext = {
  scope: SeedScope
  service: TenantDataEncryptionService | null
  dekCache: Map<string | null, string | null>
  resolveDefinition: (entityId: string, fieldKey: string) => Promise<CustomFieldDefInfo | null>
}

export type CustomFieldEncryptorConfig = {
  definitions?: CustomFieldDefIndex
  loadDefinitions?: (entityIds: readonly string[]) => Promise<CustomFieldDefIndex>
  rowId: (draft: CustomFieldDraft) => string
  createdAt: Date
  encryptValue?: (input: CustomFieldEncryptHookInput) => Promise<unknown>
  buildRows?: (drafts: readonly CustomFieldDraft[], ctx: CustomFieldBuilderHookContext) => Promise<SqlRow[]>
}

export type RowEncryptorOptions = {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  schema?: TableSchemaInfo | null
  tableColumns?: Map<string, Set<string>> | null
  jsonbColumns?: Map<string, Set<string>> | null
  fallbackJsonbColumns?: Record<string, ReadonlySet<string>> | Map<string, ReadonlySet<string>> | null
  customFields?: CustomFieldEncryptorConfig
}

export type RowEncryptor = {
  encryptRows: (entityId: string, table: string, rows: SqlRow[]) => Promise<SqlRow[]>
  buildCustomFieldRows: (drafts: readonly CustomFieldDraft[]) => Promise<SqlRow[]>
  droppedColumns: () => string[]
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

export function customFieldColumnForKind(kind: string): CustomFieldValueColumn {
  switch (kind) {
    case 'multiline':
      return 'value_multiline'
    case 'integer':
      return 'value_int'
    case 'float':
      return 'value_float'
    case 'boolean':
      return 'value_bool'
    default:
      return 'value_text'
  }
}

export function customFieldColumnForValue(value: unknown): CustomFieldValueColumn {
  if (typeof value === 'boolean') return 'value_bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'value_int' : 'value_float'
  return 'value_text'
}

export function resolvePerfEncryptionService(
  container: Pick<AppContainer, 'hasRegistration' | 'resolve'>,
  em: EntityManager,
): TenantDataEncryptionService | null {
  try {
    if (container.hasRegistration('tenantEncryptionService')) {
      return container.resolve('tenantEncryptionService') as TenantDataEncryptionService
    }
  } catch (error) {
    reportTelemetryError(error, {
      module: 'shared',
      code: 'shared.perf_seed_encryption_resolve_failed',
    })
    return resolveTenantEncryptionService(em)
  }
  return resolveTenantEncryptionService(em)
}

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

function storeCustomFieldValue(column: CustomFieldValueColumn, stored: unknown): SqlValue {
  if (stored === null || stored === undefined) return null
  switch (column) {
    case 'value_int':
    case 'value_float':
      return Number(stored)
    case 'value_bool':
      return Boolean(stored)
    default:
      return String(stored)
  }
}

function readFallbackJsonbColumns(
  fallback: RowEncryptorOptions['fallbackJsonbColumns'],
  table: string,
): ReadonlySet<string> | null {
  if (!fallback) return null
  if (fallback instanceof Map) return fallback.get(table) ?? null
  return fallback[table] ?? null
}

function findRawEncryptedValue(payload: Record<string, unknown>, snakeColumn: string): unknown {
  if (Object.prototype.hasOwnProperty.call(payload, snakeColumn)) {
    return payload[snakeColumn]
  }
  for (const [key, value] of Object.entries(payload)) {
    if (toSnakeCase(key) === snakeColumn) return value
  }
  return undefined
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  const dropped = new Set<string>()
  const dekCache = new Map<string | null, string | null>()
  const loadedCustomFieldDefs: CustomFieldDefIndex = new Map()
  const loadedCustomFieldEntityIds = new Set<string>()

  if (options.customFields?.definitions) {
    for (const [entityId, defs] of options.customFields.definitions.entries()) {
      loadedCustomFieldDefs.set(entityId, new Map(defs))
      loadedCustomFieldEntityIds.add(entityId)
    }
  }

  const resolveTableColumns = (table: string): ReadonlySet<string> | null =>
    options.tableColumns?.get(table) ?? options.schema?.columns.get(table) ?? null

  const resolveJsonbColumns = (table: string): ReadonlySet<string> | null =>
    options.jsonbColumns?.get(table)
    ?? options.schema?.jsonbColumns.get(table)
    ?? readFallbackJsonbColumns(options.fallbackJsonbColumns, table)

  const normalizeRow = (
    table: string,
    payload: Record<string, unknown>,
    encryptedColumns: ReadonlySet<string>,
  ): SqlRow => {
    const columns = resolveTableColumns(table)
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

  const encryptRows = async (entityId: string, table: string, rows: SqlRow[]): Promise<SqlRow[]> => {
    if (!rows.length || !isTenantDataEncryptionEnabled()) return rows
    const service = options.service
    if (!service) {
      throw new Error('[internal] perfSeed: tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }

    // Fork the EntityManager per batch so TenantDataEncryptionService's EM-scoped policy memo
    // stays deduplicated within the batch while refreshing if encryption maps change between batches.
    const batchEm = typeof options.em?.fork === 'function' ? options.em.fork() : options.em
    const batchEncryptedColumnsCache = new Map<string, string[]>()
    const loadEncryptedColumns = async (
      tenantId: string | null,
      organizationId: string | null,
    ): Promise<string[] | null> => {
      if (typeof service.getEncryptedFieldNames !== 'function') return null
      const cacheKey = `${entityId}|${tenantId ?? ''}|${organizationId ?? ''}`
      const cached = batchEncryptedColumnsCache.get(cacheKey)
      if (cached !== undefined) return cached
      const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, {
        ignoreRuntimeHealth: true,
        em: batchEm,
      })
      const normalized = fields.map(toSnakeCase)
      batchEncryptedColumnsCache.set(cacheKey, normalized)
      return normalized
    }

    const rowColumns: Array<{
      row: SqlRow
      tenantId: string | null
      organizationId: string | null
      columns: string[] | null
    }> = []
    let allEmpty = true
    for (const row of rows) {
      const { tenantId, organizationId } = readScope(row)
      const columns = await loadEncryptedColumns(tenantId, organizationId)
      if (columns === null || columns.length > 0) {
        allEmpty = false
      }
      rowColumns.push({ row, tenantId, organizationId, columns })
    }
    if (allEmpty) return rows

    const output: SqlRow[] = []
    for (const { row, tenantId, organizationId, columns } of rowColumns) {
      if (columns && columns.length === 0) {
        output.push(row)
        continue
      }
      const encrypted = await service.encryptEntityPayload(entityId, { ...row }, tenantId, organizationId, {
        em: batchEm,
      })
      const encryptedSet = new Set(columns ?? [])
      const stored = normalizeRow(table, encrypted, encryptedSet)
      for (const column of columns ?? []) {
        const plaintext = row[column]
        if (plaintext == null || plaintext === '') continue
        const rawEncrypted = findRawEncryptedValue(encrypted, column)
        if (
          rawEncrypted == null
          || rawEncrypted === plaintext
          || stored[column] == null
          || stored[column] === plaintext
        ) {
          throw new Error(`[internal] Tenant encryption did not seal ${table}.${column}`)
        }
      }
      output.push(stored)
    }
    return output
  }

  const ensureCustomFieldDefsLoaded = async (entityIds: readonly string[]): Promise<void> => {
    const loader = options.customFields?.loadDefinitions
    if (!loader) return
    const missing = Array.from(new Set(entityIds)).filter((entityId) => !loadedCustomFieldEntityIds.has(entityId))
    if (!missing.length) return
    const loaded = await loader(missing)
    for (const entityId of missing) {
      loadedCustomFieldEntityIds.add(entityId)
      const defs = loaded.get(entityId)
      if (defs) loadedCustomFieldDefs.set(entityId, new Map(defs))
    }
  }

  const resolveDefinition = async (entityId: string, fieldKey: string): Promise<CustomFieldDefInfo | null> => {
    await ensureCustomFieldDefsLoaded([entityId])
    return loadedCustomFieldDefs.get(entityId)?.get(fieldKey) ?? null
  }

  const buildCustomFieldRows = async (drafts: readonly CustomFieldDraft[]): Promise<SqlRow[]> => {
    if (!drafts.length) return []
    const cfConfig = options.customFields
    if (!cfConfig) {
      throw new Error('[internal] perfSeed: customFields configuration is required to build custom field rows')
    }
    await ensureCustomFieldDefsLoaded(drafts.map((draft) => draft.entityId))
    if (cfConfig.buildRows) {
      return cfConfig.buildRows(drafts, {
        scope: options.scope,
        service: options.service,
        dekCache,
        resolveDefinition,
      })
    }

    const { tenantId, organizationId } = options.scope
    const encryptionEnabled = isTenantDataEncryptionEnabled()
    const output: SqlRow[] = []
    for (const draft of drafts) {
      const definition = loadedCustomFieldDefs.get(draft.entityId)?.get(draft.fieldKey) ?? null
      const encrypted = definition?.encrypted === true
      const column: CustomFieldValueColumn = encrypted
        ? 'value_text'
        : definition
          ? customFieldColumnForKind(definition.kind)
          : customFieldColumnForValue(draft.value)

      let stored: unknown = draft.value
      if (encrypted) {
        if (cfConfig.encryptValue) {
          stored = await cfConfig.encryptValue({
            draft,
            definition,
            tenantId,
            service: options.service,
            dekCache,
          })
        } else {
          if (encryptionEnabled && !options.service) {
            throw new Error(
              '[internal] perfSeed: tenant data encryption is enabled but TenantDataEncryptionService is unavailable',
            )
          }
          stored = await encryptCustomFieldValue(draft.value, tenantId, options.service, dekCache, {
            entityId: draft.entityId,
            fieldKey: draft.fieldKey,
          })
        }
        if (encryptionEnabled && (stored == null || String(stored) === String(draft.value))) {
          throw new Error(
            `[internal] Tenant encryption did not seal generated custom field ${draft.entityId}.${draft.fieldKey}`,
          )
        }
      }

      const row: SqlRow = {
        id: cfConfig.rowId(draft),
        entity_id: draft.entityId,
        record_id: draft.recordId,
        organization_id: organizationId,
        tenant_id: tenantId,
        field_key: draft.fieldKey,
        value_text: null,
        value_multiline: null,
        value_int: null,
        value_float: null,
        value_bool: null,
        created_at: cfConfig.createdAt,
        deleted_at: null,
      }
      row[column] = storeCustomFieldValue(column, stored)
      output.push(row)
    }
    return output
  }

  return {
    encryptRows,
    buildCustomFieldRows,
    droppedColumns: () =>
      Array.from(dropped).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  }
}
