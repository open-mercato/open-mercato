import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `integrations` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, and explicit exclusion only for
 * `integrations:integration_credentials`, already globally denied by
 * `DENIED_TABLES`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `integrations:integration_credentials` (`integration_credentials`):
 *   third-party integration credentials, OAuth tokens, API keys, and
 *   credential keys are protected secrets excluded from tenant exports.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `integrations:integration_log.message`: unredacted runtime error and
 *   diagnostic text written directly by third-party adapters and sync engines.
 * - `integrations:integration_log.payload`: opaque arbitrary JSON payload that
 *   may carry failed item data or provider diagnostics without a reviewed
 *   projection schema.
 *
 * Scoping notes:
 * - All projected tables (`integration_states`, `sync_external_id_mappings`,
 *   `integration_logs`) are strictly scoped by non-null `tenant_id` and
 *   non-null `organization_id`.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'integrations:integration_credentials': {
      reason: 'Third-party integration credentials, OAuth tokens, and API secrets are protected credentials excluded from tenant exports.',
    },
  },
  gdprReturn: {
    entities: {
      'integrations:integration_state': {
        allowFields: [
          'id',
          'integration_id',
          'is_enabled',
          'api_version',
          'reauth_required',
          'last_health_status',
          'last_health_checked_at',
          'last_health_latency_ms',
          'enabled_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'integrations:sync_external_id_mapping': {
        allowFields: [
          'id',
          'integration_id',
          'internal_entity_type',
          'internal_entity_id',
          'external_id',
          'sync_status',
          'last_synced_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'integrations:integration_log': {
        allowFields: [
          'id',
          'integration_id',
          'run_id',
          'scope_entity_type',
          'scope_entity_id',
          'level',
          'code',
          'organization_id',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
