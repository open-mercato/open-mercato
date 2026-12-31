import type { EntityManager } from '@mikro-orm/postgresql'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { upsertEncryptionMaps, invalidateEncryptionMapScopes } from '../lib/encryption-maps'
import { filterIndexDocumentForStorage } from '@open-mercato/core/modules/query_index/lib/document'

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
  { entityId: 'workflows:workflow_event', table: 'workflow_events', fields: ['event_data'] },
  { entityId: 'workflows:workflow_definition_draft', table: 'workflow_definition_drafts', fields: ['definition'] },
  { entityId: 'business_rules:business_rule', table: 'business_rules', fields: ['success_actions', 'failure_actions'] },
]

function isPlaintextValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.length > 0 && !isEncryptedPayloadShape(value)
  return true
}

async function tableExists(em: EntityManager, table: string): Promise<boolean> {
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ exists: boolean }>>(
    `select exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = ?) as "exists"`,
    [table],
  )
  return Boolean(rows?.[0]?.exists)
}

async function getExistingColumns(em: EntityManager, table: string): Promise<Set<string>> {
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ column_name: string }>>(
    `select column_name from information_schema.columns where table_schema = 'public' and table_name = ?`,
    [table],
  )
  return new Set((rows ?? []).map((row) => row.column_name))
}

async function encryptLegacyRowsForTable(
  em: EntityManager,
  encryptionService: TenantDataEncryptionService,
  tenantId: string,
  spec: (typeof SECRET_BACKFILL_TABLES)[number],
): Promise<void> {
  if (!(await tableExists(em, spec.table))) return
  const columns = await getExistingColumns(em, spec.table)
  if (!columns.has('id') || !columns.has('tenant_id')) return
  const targetFields = spec.fields.filter((field) => columns.has(field))
  if (!targetFields.length) return
  const hasOrg = columns.has('organization_id')
  const selectCols = ['id', ...(hasOrg ? ['organization_id'] : []), ...targetFields]
    .map((col) => `"${col}"`)
    .join(', ')
  const conn = em.getConnection()
  const rows = await conn.execute<Array<Record<string, unknown>>>(
    `select ${selectCols} from "${spec.table}" where tenant_id = ?`,
    [tenantId],
  )
  for (const row of rows ?? []) {
    const needsSeal = targetFields.some((field) => isPlaintextValue(row[field]))
    if (!needsSeal) continue
    const orgId = hasOrg && typeof row.organization_id === 'string' ? row.organization_id : null
    const sealed = await encryptionService.encryptEntityPayload(
      spec.entityId,
      row,
      tenantId,
      orgId,
      { em },
    )
    const setClauses = targetFields.map((field) => `"${field}" = ?`).join(', ')
    const params = [
      ...targetFields.map((field) => sealed[field] ?? null),
      row.id,
      tenantId,
    ]
    await conn.execute(
      `update "${spec.table}" set ${setClauses} where id = ? and tenant_id = ?`,
      params,
    )
  }
}

async function scrubSearchIndexSecrets(em: EntityManager, tenantId: string): Promise<void> {
  if (!(await tableExists(em, 'entity_indexes'))) return
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ id: string; entity_type: string; doc: unknown }>>(
    `select id, entity_type, doc from entity_indexes where tenant_id = ? and (
      doc::text ilike '%providerSettings%'
      or doc::text ilike '%secretKey%'
      or doc::text ilike '%secret_key%'
      or doc::text ilike '%client_secret%'
      or doc::text ilike '%clientSecret%'
      or doc::text ilike '%custom_headers%'
      or doc::text ilike '%webhook_secret%'
    )`,
    [tenantId],
  )
  for (const row of rows ?? []) {
    if (!row.doc || typeof row.doc !== 'object' || Array.isArray(row.doc)) continue
    const cleaned = filterIndexDocumentForStorage(row.doc as Record<string, unknown>, undefined, row.entity_type)
    await conn.execute(
      `update entity_indexes set doc = ?::jsonb where id = ? and tenant_id = ?`,
      [JSON.stringify(cleaned), row.id, tenantId],
    )
  }
}

export default defineUpgradeAction({
  id: 'entities.encrypt-legacy-secrets-and-reindex',
  version: '0.12.0',
  scope: 'tenant',
  requiredModules: ['entities'],
  messageKey: 'entities.upgradeActions.legacySecretEncryption.message',
  ctaKey: 'entities.upgradeActions.legacySecretEncryption.cta',
  successKey: 'entities.upgradeActions.legacySecretEncryption.success',
  loadingKey: 'entities.upgradeActions.legacySecretEncryption.loading',
  async run({ em, container, tenantId }) {
    const encryptionService = tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService')
    await upsertEncryptionMaps(em, tenantId, null, getModules(), () => {}, async (scope) => {
      if (encryptionService) {
        await invalidateEncryptionMapScopes(encryptionService, [scope])
      }
    })
    if (encryptionService && isTenantDataEncryptionEnabled()) {
      for (const spec of SECRET_BACKFILL_TABLES) {
        await encryptLegacyRowsForTable(em, encryptionService, tenantId, spec)
      }
    }
    await scrubSearchIndexSecrets(em, tenantId)
  },
})
