import type { EntityMetadata } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { getDefaultEncryptionMaps } from '@open-mercato/shared/modules/registry'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { buildEncryptionAad, decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { resolveDeclaredEncryptionKeyScope, resolveServiceReadDeks } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { resolveEncryptionKeyId, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import { encryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { quoteMaintenanceIdentifier } from '../lib/rotation-maintenance'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { ensureEncryptionMapFields, invalidateEncryptionMapScopes } from '../lib/encryption-maps'
import {
  filterIndexDocumentForStorage,
  rebuildAggregateSearchField,
} from '@open-mercato/core/modules/query_index/lib/document'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { getExcludedQueryIndexEntities } from '@open-mercato/core/modules/query_index/lib/entity-exclusions'
import {
  replaceSearchTokensForRecord,
  resolveEncryptedFieldsForTokenPolicy,
} from '@open-mercato/core/modules/query_index/lib/search-tokens'
import { purgeSearchTokens } from '@open-mercato/core/modules/query_index/lib/search-tokens-backfill'

const BACKFILL_BATCH_SIZE = 200
const MAX_CAS_RETRIES = 3
const MAX_NESTED_UNWRAP_DEPTH = 5

const SECRET_BACKFILL_TABLES: ReadonlyArray<{
  entityId: string
  table: string
  fields: readonly string[]
}> = [
  { entityId: 'payment_gateways:gateway_transaction', table: 'gateway_transactions', fields: ['client_secret', 'gateway_metadata', 'webhook_log'] },
  { entityId: 'webhooks:webhook_entity', table: 'webhooks', fields: ['secret', 'previous_secret', 'custom_headers', 'url', 'strategy_config'] },
  { entityId: 'webhooks:webhook_delivery_entity', table: 'webhook_deliveries', fields: ['target_url', 'error_message', 'payload', 'response_body', 'response_headers'] },
  { entityId: 'webhooks:webhook_ingestion_entity', table: 'webhook_ingestions', fields: ['payload', 'headers'] },
  { entityId: 'inbox_ops:inbox_settings', table: 'inbox_settings', fields: ['webhook_secret'] },
  { entityId: 'data_exit:data_exit_run', table: 'data_exit_runs', fields: ['subject_request', 'archive_password', 'ticket_ref', 'erasure_report'] },
  { entityId: 'sso:sso_config', table: 'sso_configs', fields: ['client_secret_enc'] },
  { entityId: 'security:user_mfa_method', table: 'user_mfa_methods', fields: ['secret', 'provider_metadata'] },
  { entityId: 'integrations:integration_log', table: 'integration_logs', fields: ['message'] },
  { entityId: 'workflows:workflow_instance', table: 'workflow_instances', fields: ['context', 'pending_transition'] },
  { entityId: 'workflows:workflow_definition_draft', table: 'workflow_definition_drafts', fields: ['definition'] },
  { entityId: 'business_rules:business_rule', table: 'business_rules', fields: ['success_actions', 'failure_actions'] },
]

function isPlaintextValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.length > 0 && !isEncryptedPayloadShape(value)
  return true
}

function decryptOneLayer(
  ciphertext: string,
  deks: ReadonlyArray<{ key: string }>,
  aad?: string,
): string | null {
  for (const dek of deks) {
    const plain = decryptWithAesGcm(ciphertext, dek.key, aad ? { aad } : undefined)
    if (plain !== null) return plain
    if (aad) {
      const legacyPlain = decryptWithAesGcm(ciphertext, dek.key)
      if (legacyPlain !== null) return legacyPlain
    }
  }
  return null
}

function unwrapNestedCiphertext(
  value: unknown,
  deks: ReadonlyArray<{ key: string }>,
  aad?: string,
): { repaired: boolean; plaintext: string } {
  if (typeof value !== 'string' || !isEncryptedPayloadShape(value)) {
    return { repaired: false, plaintext: '' }
  }
  const first = decryptOneLayer(value, deks, aad)
  if (first === null || !isEncryptedPayloadShape(first)) {
    return { repaired: false, plaintext: '' }
  }
  let current = first
  let depth = 1
  while (depth < MAX_NESTED_UNWRAP_DEPTH && isEncryptedPayloadShape(current)) {
    const next = decryptOneLayer(current, deks, aad)
    if (next === null) throw new Error('[internal] Nested ciphertext repair requires an unavailable inner read key.')
    current = next
    depth += 1
  }
  if (isEncryptedPayloadShape(current)) throw new Error('[internal] Nested ciphertext exceeds the supported repair depth.')
  return depth >= 2 ? { repaired: true, plaintext: current } : { repaired: false, plaintext: '' }
}

async function tableExists(em: EntityManager, table: string): Promise<boolean> {
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ exists: boolean }>>(
    `select exists (select 1 from information_schema.tables where table_schema = current_schema() and table_name = ?) as "exists"`,
    [table],
  )
  return Boolean(rows?.[0]?.exists)
}

async function getColumnTypes(em: EntityManager, table: string): Promise<Map<string, string>> {
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ column_name: string; data_type: string }>>(
    `select column_name, data_type from information_schema.columns where table_schema = current_schema() and table_name = ?`,
    [table],
  )
  return new Map((rows ?? []).map((row) => [row.column_name, (row.data_type ?? '').toLowerCase()]))
}

function isJsonColumnType(dataType: string | undefined): boolean {
  return dataType === 'json' || dataType === 'jsonb'
}

function serializeCompareValue(value: unknown, colType: string | undefined): unknown {
  if (value === null || value === undefined) return null
  if (isJsonColumnType(colType)) {
    return JSON.stringify(value)
  }
  return value
}

function compareClause(field: string, colType: string | undefined): string {
  const identifier = quoteMaintenanceIdentifier(field)
  if (colType === 'jsonb') return `${identifier} is not distinct from ?::jsonb`
  if (colType === 'json') return `${identifier}::jsonb is not distinct from ?::jsonb`
  return `${identifier} is not distinct from ?`
}

async function encryptLegacyRowsForTable(
  em: EntityManager,
  encryptionService: TenantDataEncryptionService,
  tenantId: string,
  spec: (typeof SECRET_BACKFILL_TABLES)[number],
  readDeks: ReadonlyArray<{ key: string }>,
): Promise<void> {
  if (!(await tableExists(em, spec.table))) return
  const columnTypes = await getColumnTypes(em, spec.table)
  if (!columnTypes.has('id') || !columnTypes.has('tenant_id')) return
  const targetFields = spec.fields.filter((field) => columnTypes.has(field))
  if (!targetFields.length) return
  const hasOrg = columnTypes.has('organization_id')
  const hasUpdatedAt = columnTypes.has('updated_at')
  const selectCols = [
    'id',
    ...(hasOrg ? ['organization_id'] : []),
    ...(hasUpdatedAt ? ['updated_at'] : []),
    ...targetFields,
  ]
    .map((col) => `"${col}"`)
    .join(', ')
  const conn = em.getConnection()

  const processRow = async (initialRow: Record<string, unknown>): Promise<void> => {
    let row: Record<string, unknown> | undefined = initialRow
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      if (!row) return
      const payloadToSeal: Record<string, unknown> = { ...row }
      let needsUpdate = false
      for (const field of targetFields) {
        const currentVal = row[field]
        if (isPlaintextValue(currentVal)) {
          needsUpdate = true
          continue
        }
        const aad = buildEncryptionAad({ keyId: tenantId, entityId: spec.entityId, field })
        const nested = unwrapNestedCiphertext(currentVal, readDeks, aad)
        if (nested.repaired) {
          needsUpdate = true
          if (isJsonColumnType(columnTypes.get(field))) {
            try {
              payloadToSeal[field] = JSON.parse(nested.plaintext)
            } catch {
              payloadToSeal[field] = nested.plaintext
            }
          } else {
            payloadToSeal[field] = nested.plaintext
          }
        }
      }
      if (!needsUpdate) return

      const orgId = hasOrg && typeof row.organization_id === 'string' ? row.organization_id : null
      const sealed = await encryptionService.encryptEntityPayload(
        spec.entityId,
        payloadToSeal,
        tenantId,
        orgId,
        { em },
      )
      const setClauses = [
        ...targetFields.map((field) => {
          const colType = columnTypes.get(field)
          if (colType === 'jsonb') return `"${field}" = ?::jsonb`
          if (colType === 'json') return `"${field}" = ?::json`
          return `"${field}" = ?`
        }),
        ...(hasUpdatedAt ? [`"updated_at" = now()`] : []),
      ].join(', ')
      const setParams = targetFields.map((field) => {
        const value = sealed[field] ?? null
        if (value === null) return null
        if (isJsonColumnType(columnTypes.get(field))) {
          return JSON.stringify(value)
        }
        return value
      })
      const casClauses = targetFields.map((field) => compareClause(field, columnTypes.get(field)))
      const casParams = targetFields.map((field) => serializeCompareValue(row![field], columnTypes.get(field)))
      if (hasUpdatedAt) {
        casClauses.push(`"updated_at" is not distinct from ?`)
        casParams.push(row.updated_at ?? null)
      }
      const updated = await conn.execute<Array<{ id: string }>>(
        `update "${spec.table}" set ${setClauses} where id = ? and tenant_id = ? and ${casClauses.join(' and ')} returning id`,
        [...setParams, row.id, tenantId, ...casParams],
      )
      if (Array.isArray(updated) && updated.length === 1) {
        return
      }
      const refreshed: Array<Record<string, unknown>> = await conn.execute<Array<Record<string, unknown>>>(
        `select ${selectCols} from "${spec.table}" where id = ? and tenant_id = ?`,
        [row.id, tenantId],
      )
      row = refreshed?.[0]
    }
    throw new Error(
      `[internal] Concurrent write conflict while encrypting ${spec.table} row ${String(initialRow.id)}; retry the upgrade action.`,
    )
  }

  let lastId: unknown = null
  for (;;) {
    const batch = lastId === null
      ? await conn.execute<Array<Record<string, unknown>>>(
          `select ${selectCols} from "${spec.table}" where tenant_id = ? order by id asc limit ?`,
          [tenantId, BACKFILL_BATCH_SIZE],
        )
      : await conn.execute<Array<Record<string, unknown>>>(
          `select ${selectCols} from "${spec.table}" where tenant_id = ? and id > ? order by id asc limit ?`,
          [tenantId, lastId, BACKFILL_BATCH_SIZE],
        )
    if (!Array.isArray(batch) || batch.length === 0) break
    for (const row of batch) {
      await processRow(row)
    }
    if (batch.length < BACKFILL_BATCH_SIZE) break
    lastId = batch[batch.length - 1]?.id ?? null
    if (lastId === null) break
  }
}

type StoredRow = Record<string, unknown>
type StoredRowRepair = (row: StoredRow, columns: ReadonlyMap<string, string>) => Promise<StoredRow>

function normalizedField(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

function metadataColumn(meta: EntityMetadata, field: string): string | null {
  const normalized = normalizedField(field)
  for (const property of Object.values(meta.properties)) {
    const fieldNames = property.fieldNames ?? []
    if (normalizedField(property.name) === normalized || fieldNames.some((column) => normalizedField(column) === normalized)) {
      return fieldNames.length === 1 ? fieldNames[0] ?? null : null
    }
  }
  return null
}

async function repairStoredRows(
  em: EntityManager,
  tenantId: string,
  table: string,
  fields: readonly string[],
  repair: StoredRowRepair,
): Promise<void> {
  if (!(await tableExists(em, table))) return
  const types = await getColumnTypes(em, table)
  if (!types.has('id') || !types.has('tenant_id')) return
  const columns = [...new Set([
    'id',
    ...(types.has('organization_id') ? ['organization_id'] : []),
    ...(types.has('updated_at') ? ['updated_at'] : []),
    ...fields.filter((field) => types.has(field)),
  ])]
  const selected = columns.map((column) => column === 'updated_at'
    ? `${quoteMaintenanceIdentifier(column)}::text as ${quoteMaintenanceIdentifier(column)}`
    : quoteMaintenanceIdentifier(column)).join(', ')
  const qualified = quoteMaintenanceIdentifier(table)
  const conn = em.getConnection()
  let cursor: unknown = null
  for (;;) {
    const rows = await conn.execute<StoredRow[]>(
      `select ${selected} from ${qualified} where tenant_id = ?${cursor === null ? '' : ' and id > ?'} order by id asc limit ?`,
      [tenantId, ...(cursor === null ? [] : [cursor]), BACKFILL_BATCH_SIZE],
    )
    if (!rows.length) return
    for (const original of rows) {
      let row: StoredRow | undefined = original
      let complete = false
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
        if (!row) {
          complete = true
          break
        }
        const updates = await repair(row, types)
        const entries = Object.entries(updates)
        if (!entries.length) {
          complete = true
          break
        }
        for (const [field] of entries) {
          if (!columns.includes(field) || ['id', 'tenant_id', 'organization_id', 'updated_at'].includes(field)) {
            throw new Error('[internal] Nested ciphertext repair returned an unsupported storage column.')
          }
        }
        const assignments = entries.map(([field]) => `${quoteMaintenanceIdentifier(field)} = ?${isJsonColumnType(types.get(field)) ? `::${types.get(field)}` : ''}`)
        const parameters = entries.map(([field, value]) => serializeCompareValue(value, types.get(field)))
        if (types.has('updated_at')) assignments.push('"updated_at" = now()')
        const comparisonColumns = columns.filter((column) => column !== 'id' && column !== 'organization_id')
        const predicates = comparisonColumns.map((column) => compareClause(column, types.get(column)))
        const orgScope = types.has('organization_id') ? ' and organization_id is not distinct from ?' : ''
        const orgParameters = types.has('organization_id') ? [row.organization_id ?? null] : []
        const written = await conn.execute<Array<{ id: unknown }>>(
          `update ${qualified} set ${assignments.join(', ')} where id = ? and tenant_id = ?${orgScope} and ${predicates.join(' and ')} returning id`,
          [...parameters, row.id, tenantId, ...orgParameters, ...comparisonColumns.map((column) => serializeCompareValue(row![column], types.get(column)))],
        )
        if (written.length === 1) {
          complete = true
          break
        }
        const refreshed: StoredRow[] = await conn.execute<StoredRow[]>(
          `select ${selected} from ${qualified} where id = ? and tenant_id = ?`,
          [row.id, tenantId],
        )
        row = refreshed[0]
      }
      if (!complete && row) throw new Error('[internal] Concurrent write conflict during nested ciphertext repair; retry the upgrade action.')
    }
    if (rows.length < BACKFILL_BATCH_SIZE) return
    const next = rows[rows.length - 1]?.id
    if (next === undefined || next === null || next === cursor) throw new Error('[internal] Nested ciphertext repair cursor did not advance.')
    cursor = next
  }
}

async function encryptedEntityFields(em: EntityManager, tenantId: string): Promise<Map<string, Set<string>>> {
  const inventory = new Map<string, Set<string>>()
  const addRules = (entityId: string, rules: readonly { field: string; hashField?: string | null }[]) => {
    const fields = inventory.get(entityId) ?? new Set<string>()
    for (const rule of rules) {
      fields.add(rule.field)
      if (rule.hashField) fields.add(rule.hashField)
    }
    inventory.set(entityId, fields)
  }
  for (const map of getDefaultEncryptionMaps(getModules())) addRules(map.entityId, map.fields)
  if (!(await tableExists(em, 'encryption_maps'))) return inventory
  const conn = em.getConnection()
  let cursor: string | null = null
  for (;;) {
    const rows: Array<{ id: string; entity_id: string; fields_json: unknown }> = await conn.execute(
      `select id, entity_id, fields_json from encryption_maps where (tenant_id = ? or tenant_id is null) and is_active = true and deleted_at is null${cursor === null ? '' : ' and id > ?'} order by id asc limit ?`,
      [tenantId, ...(cursor === null ? [] : [cursor]), BACKFILL_BATCH_SIZE],
    )
    for (const row of rows) {
      const rules = typeof row.fields_json === 'string' ? JSON.parse(row.fields_json) as unknown : row.fields_json
      if (!Array.isArray(rules)) throw new Error('[internal] Invalid encryption map while inventorying nested ciphertext repair.')
      for (const rule of rules as unknown[]) {
        if (!rule || typeof rule !== 'object') throw new Error('[internal] Invalid encryption field while inventorying nested ciphertext repair.')
        const candidate = rule as Record<string, unknown>
        if (typeof candidate.field !== 'string') throw new Error('[internal] Invalid encryption field while inventorying nested ciphertext repair.')
        addRules(row.entity_id, [{ field: candidate.field, hashField: typeof candidate.hashField === 'string' ? candidate.hashField : null }])
      }
    }
    if (rows.length < BACKFILL_BATCH_SIZE) return inventory
    const next = rows[rows.length - 1]?.id
    if (!next || next === cursor) throw new Error('[internal] Encryption map repair inventory cursor did not advance.')
    cursor = next
  }
}

async function repairNestedMappedEntities(
  em: EntityManager,
  service: TenantDataEncryptionService,
  tenantId: string,
): Promise<void> {
  const candidates = await encryptedEntityFields(em, tenantId)
  for (const meta of listEntityMetadata(em)) {
    if (!meta.tableName || !metadataColumn(meta, 'tenant_id') || !metadataColumn(meta, 'id')) continue
    if (meta.tableName === 'encryption_maps') continue
    const entityId = resolveEntityIdFromMetadata(meta)
    if (!entityId) continue
    const mappedFields = candidates.get(entityId)
    if (!mappedFields?.size) continue
    const columns = [...mappedFields].flatMap((field) => {
      const column = metadataColumn(meta, field)
      return column ? [column] : []
    })
    const keyId = resolveEncryptionKeyId(entityId, resolveDeclaredEncryptionKeyScope(entityId), tenantId)
    const deks = await resolveServiceReadDeks(service, keyId)
    await repairStoredRows(em, tenantId, meta.tableName, columns, async (row, types) => {
      const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
      const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { ignoreRuntimeHealth: true, em })
      const plaintext: StoredRow = Object.create(null) as StoredRow
      for (const field of fields) {
        const column = metadataColumn(meta, field)
        if (!column || !types.has(column)) continue
        if (!columns.includes(column)) throw new Error('[internal] Encryption policy changed during nested ciphertext repair; retry the upgrade action.')
        const aad = buildEncryptionAad({ keyId, entityId, field: normalizedField(field) })
        const opened = unwrapNestedCiphertext(row[column], deks, aad)
        if (opened.repaired) plaintext[field] = opened.plaintext
      }
      if (!Object.keys(plaintext).length) return {}
      const sealed = await service.encryptEntityPayload(entityId, plaintext, tenantId, organizationId, { em })
      for (const field of Object.keys(plaintext)) {
        if (!isEncryptedPayloadShape(sealed[field])) throw new Error('[internal] Nested entity repair did not produce encrypted storage.')
      }
      const updates: StoredRow = Object.create(null) as StoredRow
      for (const [field, value] of Object.entries(sealed)) {
        const column = metadataColumn(meta, field)
        if (!column || !types.has(column)) throw new Error('[internal] Encrypted repair output has no mapped storage column.')
        updates[column] = value
      }
      return updates
    })
  }
}

async function readEncryptedCustomFieldKeys(
  em: EntityManager,
  tenantId: string,
  entityId: string,
  organizationId: string | null,
): Promise<Set<string>> {
  const rows = await em.getConnection().execute<Array<{ key: string }>>(
    `select key from custom_field_defs where entity_id = ? and (tenant_id = ? or tenant_id is null) and (organization_id is not distinct from ? or organization_id is null) and is_active = true and deleted_at is null and config_json::jsonb ->> 'encrypted' = 'true' order by id asc limit 501`,
    [entityId, tenantId, organizationId],
  )
  if (rows.length > 500) throw new Error('[internal] Encrypted custom field repair inventory exceeds the supported bound.')
  return new Set(rows.map((row) => row.key))
}

async function resealNestedCustomValue(
  value: unknown,
  service: TenantDataEncryptionService,
  tenantId: string,
  deks: ReadonlyArray<{ key: string }>,
  depth = 0,
): Promise<{ changed: boolean; value: unknown }> {
  if (depth > 12) throw new Error('[internal] Nested custom value exceeds the supported repair depth.')
  if (Array.isArray(value)) {
    const entries: unknown[] = []
    let changed = false
    for (const entry of value) {
      const repaired = await resealNestedCustomValue(entry, service, tenantId, deks, depth + 1)
      entries.push(repaired.value)
      changed ||= repaired.changed
    }
    return { changed, value: changed ? entries : value }
  }
  const opened = unwrapNestedCiphertext(value, deks)
  if (!opened.repaired) return { changed: false, value }
  const sealed = await encryptCustomFieldValue(opened.plaintext, tenantId, service)
  if (!isEncryptedPayloadShape(sealed)) throw new Error('[internal] Nested custom field repair did not produce encrypted storage.')
  return { changed: true, value: sealed }
}

async function repairNestedDocumentStores(
  em: EntityManager,
  service: TenantDataEncryptionService,
  tenantId: string,
  deks: ReadonlyArray<{ key: string }>,
): Promise<void> {
  const hasDefinitions = await tableExists(em, 'custom_field_defs')
  const keysCache = new Map<string, Set<string>>()
  const customKeys = async (entityId: string, organizationId: string | null): Promise<Set<string>> => {
    if (!hasDefinitions) return new Set()
    const cacheKey = JSON.stringify([entityId, organizationId])
    const cached = keysCache.get(cacheKey)
    if (cached) return cached
    const keys = await readEncryptedCustomFieldKeys(em, tenantId, entityId, organizationId)
    if (keysCache.size >= 32) keysCache.delete(keysCache.keys().next().value!)
    keysCache.set(cacheKey, keys)
    return keys
  }
  for (const table of ['custom_entities_storage', 'entity_indexes']) {
    await repairStoredRows(em, tenantId, table, ['entity_type', 'entity_id', 'doc'], async (row) => {
      if (!row.doc || typeof row.doc !== 'object' || Array.isArray(row.doc) || typeof row.entity_type !== 'string') return {}
      const entityId = row.entity_type
      const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
      const doc = row.doc as StoredRow
      const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { ignoreRuntimeHealth: true, em })
      const fieldNames = new Map(Object.keys(doc).map((field) => [normalizedField(field), field]))
      const plaintext: StoredRow = Object.create(null) as StoredRow
      const keyId = resolveEncryptionKeyId(entityId, resolveDeclaredEncryptionKeyScope(entityId), tenantId)
      const readDeks = keyId === tenantId ? deks : await resolveServiceReadDeks(service, keyId)
      for (const field of fields) {
        const docKey = fieldNames.get(normalizedField(field))
        if (!docKey) continue
        const opened = unwrapNestedCiphertext(doc[docKey], readDeks, buildEncryptionAad({ keyId, entityId, field: normalizedField(field) }))
        if (opened.repaired) plaintext[docKey] = opened.plaintext
      }
      const next = { ...doc }
      let changed = Object.keys(plaintext).length > 0
      if (changed) {
        const sealed = await service.encryptEntityPayload(entityId, plaintext, tenantId, organizationId, { em })
        for (const field of Object.keys(plaintext)) {
          if (!isEncryptedPayloadShape(sealed[field])) throw new Error('[internal] Nested index repair did not produce encrypted storage.')
          next[field] = sealed[field]
        }
      }
      const encryptedKeys = await customKeys(entityId, organizationId)
      for (const [field, value] of Object.entries(doc)) {
        if (!encryptedKeys.has(field.replace(/^cf[:_]/, '')) || Object.prototype.hasOwnProperty.call(plaintext, field)) continue
        const repaired = await resealNestedCustomValue(value, service, tenantId, deks)
        if (repaired.changed) {
          next[field] = repaired.value
          changed = true
        }
      }
      return changed ? { doc: next } : {}
    })
  }
  if (!hasDefinitions) return
  await repairStoredRows(em, tenantId, 'custom_field_values', ['entity_id', 'field_key', 'value_text', 'value_multiline'], async (row) => {
    if (typeof row.entity_id !== 'string' || typeof row.field_key !== 'string') return {}
    const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
    if (!(await customKeys(row.entity_id, organizationId)).has(row.field_key)) return {}
    const updates: StoredRow = Object.create(null) as StoredRow
    for (const field of ['value_text', 'value_multiline']) {
      const repaired = await resealNestedCustomValue(row[field], service, tenantId, deks)
      if (repaired.changed) updates[field] = repaired.value
    }
    return updates
  })
}

async function scrubSearchIndexSecrets(
  em: EntityManager,
  tenantId: string,
  encryptionService?: TenantDataEncryptionService | null,
): Promise<void> {
  const conn = em.getConnection()
  const excludedTypes = getExcludedQueryIndexEntities()
  const hasEntityIndexes = await tableExists(em, 'entity_indexes')
  const hasKysely = typeof (em as { getKysely?: unknown }).getKysely === 'function'

  if (excludedTypes.length > 0) {
    if (hasKysely) {
      await purgeSearchTokens(em, {
        tenantId,
        entityTypes: excludedTypes,
        includeIndex: hasEntityIndexes,
      })
    } else if (hasEntityIndexes) {
      const placeholders = excludedTypes.map(() => '?').join(', ')
      await conn.execute(
        `delete from entity_indexes where tenant_id = ? and entity_type in (${placeholders})`,
        [tenantId, ...excludedTypes],
      )
    }
  }
  if (!hasEntityIndexes) return

  const indexCols = await getColumnTypes(em, 'entity_indexes')
  const hasOrg = indexCols.has('organization_id')
  const searchConfig = resolveSearchConfig()
  const db = hasKysely ? em.getKysely() : null
  let lastIndexId: string | null = null
  while (true) {
    const rows: Array<{ id: string; entity_id: string; entity_type: string; organization_id?: string | null; doc: unknown }> = lastIndexId === null
      ? await conn.execute(
          `select id, entity_id, entity_type${hasOrg ? ', organization_id' : ''}, doc from entity_indexes where tenant_id = ? order by id asc limit ?`,
          [tenantId, BACKFILL_BATCH_SIZE],
        )
      : await conn.execute(
          `select id, entity_id, entity_type${hasOrg ? ', organization_id' : ''}, doc from entity_indexes where tenant_id = ? and id > ? order by id asc limit ?`,
          [tenantId, lastIndexId, BACKFILL_BATCH_SIZE],
        )
    if (!Array.isArray(rows) || rows.length === 0) break
    for (const row of rows) {
      if (!row.doc || typeof row.doc !== 'object' || Array.isArray(row.doc)) continue
      const originalDoc = row.doc as Record<string, unknown>
      const filtered = filterIndexDocumentForStorage(originalDoc, searchConfig, row.entity_type)
      const rebuilt = rebuildAggregateSearchField(filtered, { config: searchConfig, entityType: row.entity_type })
      if (JSON.stringify(rebuilt) === JSON.stringify(originalDoc)) continue
      await conn.execute(
        `update entity_indexes set doc = ?::jsonb where id = ? and tenant_id = ?`,
        [JSON.stringify(rebuilt), row.id, tenantId],
      )
      if (db && row.entity_id) {
        const orgId = hasOrg && typeof row.organization_id === 'string' ? row.organization_id : null
        const encryptedFields = await resolveEncryptedFieldsForTokenPolicy({
          entityType: row.entity_type,
          tenantId,
          organizationId: orgId,
          encryption: encryptionService ?? undefined,
          em,
        })
        await replaceSearchTokensForRecord(db, {
          entityType: row.entity_type,
          recordId: row.entity_id,
          tenantId,
          organizationId: orgId,
          doc: rebuilt,
          encryptedFields,
        })
      }
    }
    if (rows.length < BACKFILL_BATCH_SIZE) break
    const nextId = rows[rows.length - 1]?.id
    if (!nextId) break
    lastIndexId = nextId
  }
}

export default defineUpgradeAction({
  id: 'entities.encrypt-legacy-secrets-and-reindex',
  version: '0.12.0',
  scope: 'tenant',
  messageKey: 'entities.upgradeActions.legacySecretEncryption.message',
  ctaKey: 'entities.upgradeActions.legacySecretEncryption.cta',
  successKey: 'entities.upgradeActions.legacySecretEncryption.success',
  loadingKey: 'entities.upgradeActions.legacySecretEncryption.loading',
  async run({ em, container, tenantId }) {
    if (!isTenantDataEncryptionEnabled()) {
      throw new Error(
        '[internal] Cannot run entities.encrypt-legacy-secrets-and-reindex while TENANT_DATA_ENCRYPTION is disabled.',
      )
    }
    const encryptionService = tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService')
    if (!encryptionService) {
      throw new Error(
        '[internal] Cannot run entities.encrypt-legacy-secrets-and-reindex because tenantEncryptionService is unavailable.',
      )
    }
    const writeDek = await encryptionService.getWriteDek(tenantId)
    if (!writeDek?.key) {
      throw new Error(
        '[internal] Cannot run entities.encrypt-legacy-secrets-and-reindex without an active write DEK for this tenant.',
      )
    }
    const readDeks = await resolveServiceReadDeks(encryptionService, tenantId)
    const effectiveReadDeks = readDeks.length > 0 ? readDeks : [writeDek]

    const declaredMaps = getDefaultEncryptionMaps(getModules())
    const touchedScopes: Array<{ entityId: string; tenantId: string | null; organizationId: string | null }> = []
    for (const spec of declaredMaps) {
      if (spec.keyScope === 'system') continue
      const scopes = await ensureEncryptionMapFields(em, {
        entityId: spec.entityId,
        tenantId,
        organizationId: null,
        fields: spec.fields,
      })
      touchedScopes.push(...scopes)
    }
    if (touchedScopes.length > 0) {
      await invalidateEncryptionMapScopes(encryptionService, touchedScopes)
    }

    for (const spec of SECRET_BACKFILL_TABLES) {
      await encryptLegacyRowsForTable(em, encryptionService, tenantId, spec, effectiveReadDeks)
    }
    await repairNestedMappedEntities(em, encryptionService, tenantId)
    await repairNestedDocumentStores(em, encryptionService, tenantId, effectiveReadDeks)
    await scrubSearchIndexSecrets(em, tenantId, encryptionService)
  },
})
