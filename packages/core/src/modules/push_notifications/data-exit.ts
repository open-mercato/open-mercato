import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed fixed scalar leaf paths inside `push_notification_deliveries.payload`.
 *
 * Explicitly omits `payload.data` (arbitrary dynamic `Record<string, string>`
 * caller-supplied map; `notification_id` and `notification_type_id` are already
 * top-level allowlisted columns) and unknown `payload.options.*` catch-all keys.
 */
const PUSH_DELIVERY_PAYLOAD_ALLOWED_PATHS = [
  'title',
  'body',
  'silent',
  'options.sound',
  'options.badge',
  'options.image',
  'options.priority',
  'options.channelId',
  'options.body',
]

/**
 * Data Exit declaration for the Core `push_notifications` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no tenant-shared opt-in, and defense-in-depth `denyFields` only
 * for `token_snapshot`, which is already globally denied by `DENIED_COLUMNS`).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `push_notifications:push_notification_delivery.token_snapshot`: last-8
 *   fragment of the device push token (denied in `denyFields` and global
 *   `DENIED_COLUMNS`).
 * - `push_notifications:push_notification_delivery.last_error`: unredacted
 *   provider SDK and retry failure text.
 * - `push_notifications:push_notification_delivery.provider_response`: opaque
 *   provider SDK metadata that also records `sentTokenGeneration.hash` (a
 *   SHA-256 hash of the live device push token).
 * - `push_notifications:push_notification_delivery.payload.data.*` and unknown
 *   `payload.options.*` keys: arbitrary caller-supplied maps without reviewed
 *   leaf schemas.
 *
 * Scoping notes:
 * - `push_notification_deliveries` is scoped by non-null `tenant_id` and
 *   nullable `organization_id`. Organization-scoped runs strictly export rows
 *   matching `organization_id = :org` and report tenant-shared
 *   (`organization_id IS NULL`) rows in `excludedTenantShared` (standard Data
 *   Exit behavior preserved).
 */
export const dataExit: DataExitModuleDeclaration = {
  denyFields: {
    'push_notifications:push_notification_delivery': ['token_snapshot'],
  },
  gdprReturn: {
    entities: {
      'push_notifications:push_notification_delivery': {
        allowFields: [
          'id',
          'organization_id',
          'notification_id',
          'notification_type_id',
          'user_device_id',
          'user_id',
          'provider',
          'silent',
          'status',
          'attempts',
          'created_at',
          'sent_at',
          'next_retry_at',
          'updated_at',
        ],
        allowNestedPaths: {
          payload: [...PUSH_DELIVERY_PAYLOAD_ALLOWED_PATHS],
        },
      },
    },
  },
}

export default dataExit
