import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `translations` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Table classification:
 * - `translations:entity_translation` (`entity_translations`): tenant/org-scoped
 *   entity translation index rows referencing `(entity_type, entity_id)`.
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `tenant_id`: omitted as the scope root.
 * - `translations:entity_translation.translations`: dynamic nested JSONB map
 *   (`Record<locale, Record<fieldKey, string | null>>`) keyed by unbounded
 *   BCP-47 locale codes (including hyphenated tags such as `en-US` or `pt-BR`
 *   that cannot be expressed as static dot-path identifiers in
 *   `allowNestedPaths`) and arbitrary target-entity field names across peer
 *   modules (which may include unreviewed or legacy keys). Omitted fail-closed
 *   under the static leaf-path projection contract; exporting localized field
 *   values under `gdpr_return` requires a separate reviewed dynamic-map
 *   projection design.
 *
 * Scoping & external-file notes:
 * - `entity_translations` carries nullable `tenant_id` and nullable
 *   `organization_id`. Instance-level rows (`tenant_id IS NULL`) are never
 *   selected by Data Exit's `tenant_id = :tenantId` scope filter. Leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `organization_id = :org` (never leaking tenant-shared
 *   `organization_id IS NULL` rows into a single-organization export).
 * - Tenant supported-locale configuration (`translations` / `supported_locales`,
 *   a primitive `string[]`) is stored in `configs:module_config.value_json`
 *   (owned by `configs`) and is already exported by `configs`'s declaration.
 * - This module owns no out-of-database storage-driver files or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'translations:entity_translation': {
        allowFields: [
          'id',
          'entity_type',
          'entity_id',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
