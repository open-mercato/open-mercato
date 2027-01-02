import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'

/**
 * High-churn operational/log tables, append-only price history, M:N join tables, and
 * `customers:customer_interaction` excluded from `entity_indexes` and PostgreSQL
 * `search_tokens` by default.
 *
 * Operators can add extra entity IDs or opt back into a default-excluded entity via
 * `OM_QUERY_INDEX_ENTITY_BLOCKLIST` (e.g. `-customers:customer_interaction,custom:extra`).
 */
export const DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES: ReadonlySet<string> = new Set<string>([
  // CRM: high-volume interactions, stage transitions, and M:N join tables
  'customers:customer_deal_company_link',
  'customers:customer_deal_person_link',
  'customers:customer_deal_stage_transition',
  'customers:customer_interaction',
  'customers:customer_label_assignment',
  'customers:customer_person_company_link',
  'customers:customer_tag_assignment',

  // Catalog / Sales / Resources: append-only price history and M:N join tables
  'catalog:catalog_price_history_entry',
  'catalog:catalog_product_category_assignment',
  'catalog:catalog_product_tag_assignment',
  'catalog:catalog_product_variant_relation',
  'resources:resources_resource_tag_assignment',
  'sales:sales_document_tag_assignment',

  // Audit, operational logs, webhooks, technical tokens, secrets, scheduler executions, sync cursors
  'ai_assistant:ai_agent_run_step',
  'ai_assistant:ai_agent_run_tool_call',
  'ai_assistant:ai_token_usage_event',
  'audit_logs:access_log',
  'audit_logs:action_log',
  'audit_logs:command_recovery_operation',
  'business_rules:rule_execution_log',
  'communication_channels:channel_ingest_dead_letter',
  'communication_channels:message_channel_link',
  'communication_channels:system_email_delivery',
  'data_exit:data_exit_run',
  'data_sync:sync_cursor',
  'data_sync:sync_mapping',
  'inbox_ops:inbox_settings',
  'integrations:integration_credentials',
  'integrations:integration_log',
  'integrations:sync_external_id_mapping',
  'messages:message_access_token',
  'payment_gateways:gateway_transaction',
  'payment_gateways:webhook_processed_event',
  'scheduler:scheduled_job_execution',
  'scheduler:scheduled_job_occurrence',
  'security:user_mfa_method',
  'shipping_carriers:carrier_webhook_processed_event',
  'sso:sso_config',
  'webhooks:webhook_delivery_entity',
  'webhooks:webhook_entity',
  'webhooks:webhook_ingestion_entity',
  'workflows:workflow_event',
])

const logger = createLogger('query_index').child({ component: 'entity-exclusions' })
let cached: { setting: string; entityTypes: ReadonlySet<string> } | undefined
const loggedEntityTypes = new Set<string>()

function resolveExcludedQueryIndexEntitySet(): ReadonlySet<string> {
  const setting = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST ?? ''
  if (cached?.setting !== setting) {
    if (!setting) {
      cached = { setting, entityTypes: DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES }
    } else {
      const entityTypes = new Set(DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES)
      for (const rawEntry of parseCommaSeparatedList(setting)) {
        if (rawEntry.startsWith('-')) {
          const target = rawEntry.slice(1).trim()
          if (target.length > 0) entityTypes.delete(target)
        } else {
          entityTypes.add(rawEntry)
        }
      }
      cached = { setting, entityTypes }
    }
  }
  return cached.entityTypes
}

export function getExcludedQueryIndexEntities(): string[] {
  return Array.from(resolveExcludedQueryIndexEntitySet())
}

export function isQueryIndexEntityExcluded(entityType: string): boolean {
  return resolveExcludedQueryIndexEntitySet().has(entityType)
}

export function skipExcludedQueryIndexEntity(entityType: string): boolean {
  if (!isQueryIndexEntityExcluded(entityType)) return false
  if (!loggedEntityTypes.has(entityType)) {
    loggedEntityTypes.add(entityType)
    logger.info('Skipped query indexing for an excluded entity type', { entityType })
  }
  return true
}
