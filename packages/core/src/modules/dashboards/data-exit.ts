import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `dashboards` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 * - All five dashboard tables have nullable `tenant_id` and nullable
 *   `organization_id`: platform-global rows (`tenant_id IS NULL`) are never
 *   selected, and leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `"organization_id" = ?`
 *   (never leaking `organization_id IS NULL` tenant-shared rows into an org
 *   export).
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `dashboard_layouts.layout_json`: JSON array of `DashboardLayoutItem`
 *   objects where each widget entry carries an unreviewed opaque
 *   `settings: unknown` payload (cannot be leaf-projected by top-level
 *   `allowNestedPaths` and is rejected fail-closed as an object array).
 * - `tenant_id` is omitted across all 5 entities as the scope root.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'dashboards:dashboard_attention_state': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'rule_id',
          'state',
          'count_at_state',
          'snoozed_until',
          'created_at',
          'updated_at',
        ],
      },
      'dashboards:dashboard_layout': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'dashboards:dashboard_role_widgets': {
        allowFields: [
          'id',
          'role_id',
          'organization_id',
          'widget_ids_json',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'dashboards:dashboard_view_share': {
        allowFields: [
          'id',
          'owner_user_id',
          'organization_id',
          'preset_id',
          'recipient_user_id',
          'recipient_role_id',
          'is_default',
          'hidden_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'dashboards:dashboard_user_widgets': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'mode',
          'widget_ids_json',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
