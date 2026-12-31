import type { EntityManager } from '@mikro-orm/postgresql'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { getDefaultEncryptionMaps } from '@open-mercato/shared/modules/registry'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { buildEncryptionAad, decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { resolveServiceReadDeks } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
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
    if (next === null) break
    current = next
    depth += 1
  }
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
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  return value
}

function compareClause(field: string, colType: string | undefined): string {
  if (colType === 'jsonb') return `"${field}" is not distinct from ?::jsonb`
  if (colType === 'json') return `"${field}" is not distinct from ?::json`
  return `"${field}" is not distinct from ?`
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
    await scrubSearchIndexSecrets(em, tenantId, encryptionService)
  },
})
