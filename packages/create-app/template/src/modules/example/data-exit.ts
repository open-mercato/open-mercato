import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `example_todo_erp_links.values`,
 * matching the showcase ERP extension fields declared in `form-sections.ts`
 * (`erpSupplierRef`, `erpCostCenter`). Unreviewed keys in the JSONB mirror are
 * omitted fail-closed.
 */
const TODO_ERP_LINK_VALUES_PATHS = [
  'erpSupplierRef',
  'erpCostCenter',
] as const

/**
 * Data Exit declaration for the app-owned `example` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * `denyFields`, no tenant-shared opt-in, and explicit exclusion only for
 * `example:example_item`, which has no `tenant_id` or `organization_id` column
 * and is already skipped as `no_tenant_rule` in standard exports).
 *
 * Ownership & table classification:
 * - `example:example_item` (`example_items`): excluded as an unscoped demo
 *   table with no tenant or organization ownership columns.
 * - `example:todo` (`todos`): demo workspace todos. `notes` is encrypted at
 *   rest (`encryption.ts`) and decrypted in `mode: 'plain'` prior to projection.
 *   Nullable `tenant_id` / `organization_id` preserve strict scope isolation:
 *   unscoped rows (`tenant_id IS NULL`) are never exported, and leaving
 *   `includeTenantSharedRowsInOrgScope` unset prevents tenant-shared
 *   (`organization_id IS NULL`) rows from leaking into organization-scoped runs.
 * - `example:example_todo_bulk_operation` (`example_todo_bulk_operations`):
 *   durable transactional outbox rows for bulk todo completion (`todo_ids` is a
 *   primitive UUID `string[]` array).
 * - `example:example_customer_priority` (`example_customer_priorities`):
 *   customer priority links scoped by non-null `tenant_id` and `organization_id`.
 * - `example:todo_brand` (`example_todo_brands`): form-extension brand table
 *   scoped by non-null `tenant_id` and `organization_id`.
 * - `example:todo_erp_link` (`example_todo_erp_links`): external-delivery
 *   outbox mirror for todo ERP showcase fields (`values` projected strictly to
 *   reviewed `erpSupplierRef` and `erpCostCenter` leaves; `last_error_code` is
 *   a bounded enum error code, not raw error text).
 *
 * Virtual custom entity note:
 * - `ce.ts` declares the virtual entity `example:calendar_entity` and custom
 *   fields on `example:todo`; their records and values are stored in Core
 *   `entities` (`custom_entities_storage` and `custom_field_values`) rather
 *   than ORM tables owned by `example`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all five projected entities as the scope root.
 * - `example:example_todo_bulk_operation.{lease_owner,lease_expires_at}`:
 *   ephemeral worker-lease process identity and deadline columns.
 * - `example:example_todo_bulk_operation.failed_items`: object array
 *   (`Array<{ id, code }>`) rejected fail-closed by `projectGdprReturnRow`.
 * - `example:todo_erp_link.failure_reports`: object array
 *   (`CrudFormSectionOutboxFailureReport[]`) rejected fail-closed by
 *   `projectGdprReturnRow`.
 * - `example:todo_erp_link.values.*` outside `TODO_ERP_LINK_VALUES_PATHS`.
 *
 * External files audit:
 * - `example` owns no out-of-database storage-driver files or external object
 *   sources. (`api/qa-events/route.ts` is an `OM_INTEGRATION_TEST`-only
 *   diagnostic event tap, and the `attachments` custom field on `example:todo`
 *   references files owned and enumerated by `attachments` / `attachments.files`.)
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'example:example_item': {
      reason:
        'Unscoped reference demo table without tenant_id or organization_id; excluded so cross-tenant demo rows are never exported.',
    },
  },
  gdprReturn: {
    entities: {
      'example:todo': {
        allowFields: [
          'id',
          'title',
          'notes',
          'organization_id',
          'is_done',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'example:example_todo_bulk_operation': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'idempotency_key',
          'todo_ids',
          'progress_job_id',
          'status',
          'published_at',
          'publish_attempts',
          'last_publish_attempt_at',
          'next_item_index',
          'succeeded_count',
          'failed_count',
          'created_at',
          'updated_at',
        ],
      },
      'example:example_customer_priority': {
        allowFields: [
          'id',
          'customer_id',
          'priority',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'example:todo_brand': {
        allowFields: [
          'id',
          'organization_id',
          'host_id',
          'brand',
          'updated_at',
        ],
      },
      'example:todo_erp_link': {
        allowFields: [
          'id',
          'organization_id',
          'host_id',
          'sync_status',
          'sync_attempts',
          'next_attempt_at',
          'last_attempt_at',
          'last_error_code',
          'external_id',
          'delivery_revision',
          'delivery_integration_id',
          'delivery_contract_id',
          'idempotency_key',
          'pending_operation',
          'delivery_actor_id',
          'next_failure_report_at',
          'updated_at',
        ],
        allowNestedPaths: {
          values: [...TODO_ERP_LINK_VALUES_PATHS],
        },
      },
    },
  },
}

export default dataExit
