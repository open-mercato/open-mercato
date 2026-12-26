import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the standalone `@open-mercato/scheduler`
 * (`scheduler`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * extra `denyFields`, no tenant-shared opt-in, and explicit `exclude` only for
 * `scheduler:scheduler_trigger_heartbeat`, which is already globally denied by
 * `DENIED_TABLES` and has no tenant ownership).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES` and `database.ts`):
 * - `scheduler:scheduler_trigger_heartbeat` (`scheduler_trigger_heartbeats`):
 *   deployment-wide sanitized controller health counters and process instance
 *   heartbeats without tenant or organization ownership.
 *
 * Scoping notes:
 * - `scheduled_jobs` and `scheduled_job_occurrences` carry nullable `tenant_id`
 *   and nullable `organization_id` (`scope_type = 'system'` rows have
 *   `tenant_id IS NULL` and are never selected by Data Exit's `tenant_id = ?`
 *   scope filter).
 * - Leaving `includeTenantSharedRowsInOrgScope` unset keeps organization-scoped
 *   runs strictly isolated to `"organization_id" = ?` (never leaking tenant-wide
 *   `scope_type = 'tenant'` / `organization_id IS NULL` schedules or occurrences
 *   into a single organization's export; excluded tenant-shared rows are counted
 *   in the manifest).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across both projected entities as the scope root.
 * - `scheduler:scheduled_job.target_payload`: arbitrary producer- or
 *   user-defined JSONB queue/command payload (`Record<string, unknown>`)
 *   without a fixed reviewed scalar leaf schema (may embed arbitrary nested
 *   objects, parameters, or unreviewed personal data).
 * - `scheduler:scheduled_job_occurrence.{lease_owner,lease_expires_at}`:
 *   ephemeral active-clock controller/worker claim leasing state and process
 *   instance identifiers. (`attention_reason` holds bounded symbolic status
 *   codes such as `execution_error` or `worker_claim_stale` and remains
 *   exported.)
 *
 * External files audit:
 * - `scheduler` owns no out-of-database files, attachments, or external object
 *   sources (Redis/BullMQ or PostgreSQL trigger storage holds transient
 *   execution scheduling state only).
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'scheduler:scheduler_trigger_heartbeat': {
      reason: 'Deployment-wide scheduler controller health state with no tenant ownership.',
    },
  },
  gdprReturn: {
    entities: {
      'scheduler:scheduled_job_execution': {
        allowFields: [
          'id',
          'organization_id',
          'scheduled_job_id',
          'run_id',
          'scope_type',
          'trigger_source',
          'triggered_by_user_id',
          'started_at',
          'finished_at',
          'attempts_made',
          'outcome',
        ],
      },
      'scheduler:scheduled_job': {
        allowFields: [
          'id',
          'organization_id',
          'scope_type',
          'name',
          'description',
          'schedule_type',
          'schedule_value',
          'timezone',
          'target_type',
          'target_queue',
          'target_command',
          'require_feature',
          'is_enabled',
          'trigger_revision',
          'last_run_at',
          'next_run_at',
          'source_type',
          'source_module',
          'created_at',
          'updated_at',
          'deleted_at',
          'created_by_user_id',
          'updated_by_user_id',
        ],
      },
      'scheduler:scheduled_job_occurrence': {
        allowFields: [
          'id',
          'scheduled_job_id',
          'organization_id',
          'scope_type',
          'trigger_revision',
          'scheduled_at',
          'delivery_state',
          'execution_state',
          'attempt_count',
          'next_retry_at',
          'claimed_at',
          'settled_at',
          'attention_reason',
          'resolved_at',
          'resolved_by_user_id',
          'resolution_outcome',
          'queue_job_id',
          'trigger_source',
          'triggered_by_user_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
