import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `directory` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * `denyFields`, no tenant-shared opt-in, and explicit exclusion only for
 * `directory:tenant` whose table `tenants` is already policy-exempt in Data
 * Exit's `GLOBAL_TABLES`).
 *
 * Table classification:
 * - `directory:tenant` (`tenants`): excluded as the scope root table with no
 *   `tenant_id` column; tenant id and name are written to the archive manifest
 *   instead, and instance-wide tenant rows are never exported.
 * - `directory:organization` (`organizations`): tenant-owned organizational
 *   hierarchy, display names, slugs, branding URLs, and materialized path
 *   metadata (`ancestor_ids`, `child_ids`, `descendant_ids` are primitive UUID
 *   `string[]` arrays).
 *
 * Scoping & isolation notes:
 * - `organizations` carries non-null `tenant_id` and no `organization_id`
 *   column (`id` is the organization's own primary key): tenant-scoped runs
 *   export all organizations matching `tenant_id = :tenantId`, while
 *   organization-scoped runs automatically policy-exempt `organizations` as
 *   `tenant_only_in_organization_scope` so sibling organizations never leak
 *   into a single-organization export.
 * - Leaving `includeTenantSharedRowsInOrgScope` unset preserves strict
 *   organization isolation and standard Data Exit parity.
 *
 * Explicit GDPR return omissions:
 * - `directory:tenant` (`tenants`): instance-level scope root table.
 * - `directory:organization.tenant_id`: omitted as the scope root.
 *
 * External objects & cross-module config notes:
 * - `organizations.logo_url` stores either an external `http(s)` image URL or
 *   an internal `/api/attachments/(image|file)/...` reference; any uploaded
 *   logo binary is owned and enumerated by the `attachments` module, so
 *   `directory` owns no out-of-database storage-driver files or external object
 *   sources.
 * - Tenant legal-entity identity settings (`directory` / `legal_entity`) are
 *   persisted as a plain JSON object in `configs:module_config.value_json`
 *   (owned by `configs`), which `configs` omits fail-closed pending a separate
 *   reviewed per-owner projection design for heterogeneous `module_configs`
 *   object payloads.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'directory:tenant': {
      reason:
        'Scope root table with no tenant_id column; the tenant id and name are written to the manifest instead and instance-wide tenant rows are never exported.',
    },
  },
  gdprReturn: {
    entities: {
      'directory:organization': {
        allowFields: [
          'id',
          'name',
          'slug',
          'logo_url',
          'logo_preserve_aspect_ratio',
          'is_active',
          'parent_id',
          'root_id',
          'tree_path',
          'depth',
          'ancestor_ids',
          'child_ids',
          'descendant_ids',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
