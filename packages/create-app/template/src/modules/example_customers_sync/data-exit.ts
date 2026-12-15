import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the app-owned `example_customers_sync` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - `example_customer_interaction_mappings` is strictly scoped by non-null
 *   `tenant_id` and non-null `organization_id`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `last_error`: unredacted runtime sync error string that may echo internal
 *   diagnostics or unreviewed payload snippets.
 *
 * External files audit:
 * - `example_customers_sync` owns no out-of-database storage-driver files or
 *   external object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'example_customers_sync:example_customer_interaction_mapping': {
        allowFields: [
          'id',
          'organization_id',
          'interaction_id',
          'todo_id',
          'sync_status',
          'last_synced_at',
          'source_updated_at',
          'deleted_at',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
