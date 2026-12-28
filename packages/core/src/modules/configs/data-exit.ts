import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `configs` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no denyFields, and no tenant-shared opt-in).
 *
 * Retention & tenant configuration classification:
 * - `configs:module_config` (`module_configs`): tenant-scoped module
 *   configuration store, including GDPR per-class retention periods managed by
 *   `privacyRetentionSettingsService` (e.g. `audit_logs` /
 *   `retention.actionLogDays`, `sales` / `retention.commercialRecordsDays`,
 *   stored as scalar `number | null` in `value_json`) as well as scalar and
 *   primitive-array tenant settings (`boolean`, `number`, `string`, `string[]`).
 * - `value_json` is allowlisted at the top level WITHOUT `allowNestedPaths` so
 *   Data Exit's default-deny projection (`projectGdprReturnRecord` /
 *   `projectGdprReturnRow`) safely exports scalar retention periods and
 *   primitive arrays while failing closed and omitting all unreviewed plain
 *   JSON objects (e.g. `auth.role_acl_sync_fingerprint`,
 *   `agent_orchestrator.otel_export`, `notifications.delivery_config`) and
 *   object arrays (e.g. `ai_assistant.mcp_servers`).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `value_json` when holding a plain JSON object or an array containing
 *   objects: omitted fail-closed by `projectGdprReturnRecord` /
 *   `projectGdprReturnRow` (exporting heterogeneous peer-owned JSON objects
 *   requires a separate reviewed per-owner projection design).
 *
 * Scoping & external-file notes:
 * - `module_configs` carries nullable `tenant_id` and nullable
 *   `organization_id`. Instance-global rows (`tenant_id IS NULL`, including
 *   instance defaults and global operator/sync ledgers) are never selected by
 *   Data Exit's `tenant_id = ?` scope filter.
 * - Leaving `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped
 *   runs strictly isolated to `organization_id = ?` (never leaking tenant-wide
 *   `organization_id IS NULL` rows such as tenant retention settings into a
 *   single-organization export).
 * - This module owns no out-of-database files or external object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'configs:module_config': {
        allowFields: [
          'id',
          'module_id',
          'name',
          'value_json',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
