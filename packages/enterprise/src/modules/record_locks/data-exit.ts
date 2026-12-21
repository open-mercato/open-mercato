import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `record_locks` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, and explicit exclusion only for `record_locks:record_lock`
 * already denied globally by `DENIED_TABLES`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `record_locks:record_lock` (`record_locks`): ephemeral record edit locks
 *   and lock ownership tokens are short-lived concurrency credentials excluded
 *   from tenant exports.
 *
 * Explicit GDPR return field omissions:
 * - `tenant_id` is omitted as the scope root.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'record_locks:record_lock': {
      reason: 'Ephemeral record edit locks and lock ownership tokens are short-lived concurrency credentials excluded from tenant exports.',
    },
  },
  gdprReturn: {
    entities: {
      'record_locks:record_lock_conflict': {
        allowFields: [
          'id',
          'resource_kind',
          'resource_id',
          'status',
          'resolution',
          'base_action_log_id',
          'incoming_action_log_id',
          'conflict_actor_user_id',
          'incoming_actor_user_id',
          'resolved_by_user_id',
          'resolved_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
