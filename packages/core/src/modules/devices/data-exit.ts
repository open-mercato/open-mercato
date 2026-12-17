import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `devices` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `push_token`, which is already globally denied by `DENIED_COLUMNS`).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `devices:user_device.push_token`: long-lived encrypted push provider token
 *   credential (denied in `denyFields` and global `DENIED_COLUMNS`).
 *
 * Scoping notes:
 * - `user_devices` is scoped by non-null `tenant_id` and nullable
 *   `organization_id`. Organization-scoped runs strictly export rows matching
 *   `organization_id = :org` and report tenant-shared (`organization_id IS NULL`)
 *   rows in `excludedTenantShared` (standard Data Exit behavior preserved).
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'devices:user_device': ['push_token'],
  },
  gdprReturn: {
    entities: {
      'devices:user_device': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'device_id',
          'platform',
          'client_app_version',
          'os_version',
          'locale',
          'push_provider',
          'push_token_updated_at',
          'last_seen_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
