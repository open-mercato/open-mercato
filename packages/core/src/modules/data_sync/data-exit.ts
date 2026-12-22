import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `data_sync` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in) and leaves operational
 * retention pruning of terminal `sync_runs` untouched.
 *
 * Scoping notes:
 * - All four tables (`sync_runs`, `sync_cursors`, `sync_mappings`,
 *   `sync_schedules`) are strictly scoped by non-null `tenant_id` and non-null
 *   `organization_id`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all projected entities as the scope root.
 * - `data_sync:sync_run.{cursor,initial_cursor}` and
 *   `data_sync:sync_cursor.cursor`: free-form adapter-defined pagination cursor
 *   strings that may embed upstream provider URLs (e.g., `nextUrl`), signed
 *   pagination tokens, or opaque JSON payloads without a reviewed projection.
 * - `data_sync:sync_run.last_error`: unredacted runtime error text written by
 *   third-party sync adapters and execution workers.
 * - `data_sync:sync_run.parameters`: opaque adapter-declared
 *   `Record<string, unknown>` run parameters without a fixed reviewed leaf
 *   schema.
 * - `data_sync:sync_mapping.mapping`: opaque adapter-specific
 *   `Record<string, unknown>` field-mapping payload (including dynamic keys and
 *   nested field-rule object arrays) without a fixed reviewed leaf schema.
 *
 * External files audit:
 * - `data_sync` owns no out-of-database file store, attachments, or external
 *   object sources (queue jobs in `data-sync-import` / `data-sync-export` are
 *   transient execution jobs and remote sync endpoints are external systems).
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'data_sync:sync_run': {
        allowFields: [
          'id',
          'integration_id',
          'entity_type',
          'direction',
          'status',
          'created_count',
          'updated_count',
          'skipped_count',
          'failed_count',
          'batches_completed',
          'progress_job_id',
          'job_id',
          'triggered_by',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'data_sync:sync_cursor': {
        allowFields: [
          'id',
          'integration_id',
          'entity_type',
          'direction',
          'organization_id',
          'updated_at',
        ],
      },
      'data_sync:sync_mapping': {
        allowFields: [
          'id',
          'integration_id',
          'entity_type',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'data_sync:sync_schedule': {
        allowFields: [
          'id',
          'integration_id',
          'entity_type',
          'direction',
          'schedule_type',
          'schedule_value',
          'timezone',
          'full_sync',
          'is_enabled',
          'scheduled_job_id',
          'last_run_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
