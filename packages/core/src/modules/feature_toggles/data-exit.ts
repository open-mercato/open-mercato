import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `feature_toggles` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * `denyFields`, no tenant-shared opt-in, and explicit exclusion only for
 * `feature_toggles:feature_toggle` whose table `feature_toggles` is already
 * policy-exempt in Data Exit's `GLOBAL_TABLES`).
 *
 * Table classification:
 * - `feature_toggles:feature_toggle` (`feature_toggles`): excluded as
 *   instance-wide global feature toggle definitions with no `tenant_id` column.
 * - `feature_toggles:feature_toggle_override` (`feature_toggle_overrides`):
 *   tenant-scoped feature toggle overrides (`toggle_id`, `value`).
 *
 * Value projection & explicit GDPR return omissions:
 * - `feature_toggles:feature_toggle` (`feature_toggles`): instance-only global
 *   toggle catalog without tenant ownership.
 * - `feature_toggles:feature_toggle_override.tenant_id`: omitted as the scope
 *   root.
 * - `feature_toggles:feature_toggle_override.value` is allowlisted at the top
 *   level WITHOUT `allowNestedPaths` (matching `configs:module_config.value_json`)
 *   so Data Exit's default-deny projection (`projectGdprReturnRecord` /
 *   `projectGdprReturnRow`) safely exports scalar toggle overrides (`boolean`,
 *   `string`, `number`, `null`) and primitive arrays while failing closed and
 *   omitting unreviewed plain JSON objects (e.g. `type = 'json'` object
 *   payloads) and object arrays. Exporting arbitrary `json`-type override
 *   objects requires a separate reviewed per-toggle projection design.
 *
 * Scoping & external-file notes:
 * - `feature_toggle_overrides` carries non-null `tenant_id` and no
 *   `organization_id` column: tenant-scoped runs export all overrides matching
 *   `tenant_id = :tenantId`, while organization-scoped runs automatically
 *   policy-exempt the table as `tenant_only_in_organization_scope` so
 *   tenant-wide overrides never leak into a single-organization export.
 * - Leaving `includeTenantSharedRowsInOrgScope` unset preserves strict
 *   organization isolation and standard Data Exit parity.
 * - This module owns no out-of-database storage-driver files or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'feature_toggles:feature_toggle': {
      reason:
        'Instance-wide global feature toggle definitions with no tenant ownership; per-tenant overrides are exported via feature_toggles:feature_toggle_override.',
    },
  },
  gdprReturn: {
    entities: {
      'feature_toggles:feature_toggle_override': {
        allowFields: [
          'id',
          'toggle_id',
          'value',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
