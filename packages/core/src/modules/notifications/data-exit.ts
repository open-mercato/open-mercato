import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe leaf paths inside `notifications.action_data`
 * (`NotificationActionData`).
 *
 * Explicitly omits `actions` (array of action objects carrying internal
 * `commandId` dispatch identifiers and navigation metadata).
 */
const NOTIFICATION_ACTION_DATA_ALLOWED_PATHS = [
  'primaryActionId',
]

/**
 * Reviewed scalar leaf paths inside `notifications.push_options`, matching
 * the known keys of `pushOptionsSchema` while omitting `.catchall(z.unknown())`
 * provider-specific passthrough payloads.
 */
const NOTIFICATION_PUSH_OPTIONS_ALLOWED_PATHS = [
  'sound',
  'badge',
  'image',
  'priority',
  'channelId',
  'body',
]

/**
 * Data Exit declaration for the Core `notifications` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 * - `notifications` has `tenant_id` and nullable `organization_id`; leaving
 *   `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped runs
 *   strictly isolated to `"organization_id" = ?` (never leaking tenant-shared
 *   `organization_id IS NULL` rows into an org export).
 * - `notification_types`, `notification_type_overrides`, and
 *   `notification_preferences` are tenant-scoped without `organization_id`
 *   (system-wide `notification_types` with `tenant_id IS NULL` are never
 *   selected; tenant-owned rows export in tenant scope and are policy-exempt
 *   as `tenant_only_in_organization_scope` in organization scope).
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `notifications.title_variables` and `notifications.body_variables`:
 *   unbounded producer-defined `Record<string, string>` interpolation maps
 *   without a fixed reviewed leaf schema (rendered `title` and `body` text
 *   columns and `title_key`/`body_key` are exported).
 * - `notifications.delivery_state`: internal channel completion markers and temporary delivery leases.
 * - `notifications.data`: arbitrary app-defined `Record<string, string>` push
 *   and in-app payload map without a fixed reviewed leaf schema.
 * - `notifications.action_data.actions`: array of action objects containing
 *   internal server `commandId` bindings (safe `action_data.primaryActionId`
 *   is exported).
 * - `notifications.action_result`: opaque arbitrary command execution result
 *   payload.
 * - `notifications.push_options.*` passthrough keys outside
 *   `sound`/`badge`/`image`/`priority`/`channelId`/`body`.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'notifications:notification': {
        allowFields: [
          'id',
          'organization_id',
          'recipient_user_id',
          'type',
          'title_key',
          'body_key',
          'title',
          'body',
          'icon',
          'severity',
          'status',
          'action_taken',
          'source_module',
          'source_entity_type',
          'source_entity_id',
          'link_href',
          'group_key',
          'channels',
          'created_at',
          'read_at',
          'actioned_at',
          'dismissed_at',
          'expires_at',
        ],
        allowNestedPaths: {
          action_data: [...NOTIFICATION_ACTION_DATA_ALLOWED_PATHS],
          push_options: [...NOTIFICATION_PUSH_OPTIONS_ALLOWED_PATHS],
        },
      },
      'notifications:notification_type': {
        allowFields: [
          'id',
          'label_key',
          'description_key',
          'category',
          'silent',
          'non_opt_out',
          'created_at',
          'updated_at',
        ],
      },
      'notifications:notification_type_override': {
        allowFields: [
          'id',
          'notification_type_id',
          'channels',
          'non_opt_out',
          'created_at',
          'updated_at',
        ],
      },
      'notifications:notification_preference': {
        allowFields: [
          'id',
          'user_id',
          'notification_type_id',
          'channel',
          'enabled',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
