import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar and primitive-array leaf paths inside
 * `perspectives.settings_json` and `role_perspectives.settings_json`.
 *
 * Matches the static scalar / string-array properties of
 * `perspectiveSettingsSchema` (`data/validators.ts`):
 * - `columnOrder`: ordered `string[]` of column identifiers
 * - `pageSize`: bounded positive integer
 * - `searchValue`: saved table search string
 *
 * Explicitly omitted nested paths inside `settings_json`:
 * - `columnVisibility`: dynamic per-table `Record<string, boolean>` map (no
 *   fixed static leaf keys; rejected fail-closed as a non-leaf plain object).
 * - `columnSizing`: dynamic per-table `Record<string, number>` map (no fixed
 *   static leaf keys; rejected fail-closed as a non-leaf plain object).
 * - `filters`: arbitrary opaque `Record<string, unknown>` filter payload.
 * - `sorting`: array of `{ id, desc? }` objects (cannot be projected by flat
 *   leaf paths and rejected fail-closed as an object array).
 */
const PERSPECTIVE_SETTINGS_ALLOWED_PATHS = [
  'columnOrder',
  'pageSize',
  'searchValue',
] as const

/**
 * Data Exit declaration for the Core `perspectives` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Scoping notes:
 * - Both `perspectives` and `role_perspectives` carry nullable `tenant_id` and
 *   nullable `organization_id`: platform-global rows (`tenant_id IS NULL`) are
 *   never selected by Data Exit's `tenant_id = ?` scope filter, and leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `organization_id = ?` (never leaking
 *   `organization_id IS NULL` tenant-shared rows into an org export).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across both entities as the scope root.
 * - `settings_json.columnVisibility`, `settings_json.columnSizing`,
 *   `settings_json.filters`, and `settings_json.sorting` (see above).
 *
 * External files audit:
 * - `perspectives` owns no out-of-database files, attachments, or external
 *   object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'perspectives:perspective': {
        allowFields: [
          'id',
          'user_id',
          'organization_id',
          'table_id',
          'name',
          'is_default',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings_json: [...PERSPECTIVE_SETTINGS_ALLOWED_PATHS],
        },
      },
      'perspectives:role_perspective': {
        allowFields: [
          'id',
          'role_id',
          'organization_id',
          'table_id',
          'name',
          'is_default',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings_json: [...PERSPECTIVE_SETTINGS_ALLOWED_PATHS],
        },
      },
    },
  },
}

export default dataExit
