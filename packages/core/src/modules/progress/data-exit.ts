import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `progress` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in) and leaves operational
 * retention pruning of terminal leaf `progress_jobs` untouched.
 *
 * Scoping notes:
 * - `progress_jobs` carries non-null `tenant_id` and nullable
 *   `organization_id`; leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `"organization_id" = ?`
 *   (never leaking tenant-wide `organization_id IS NULL` jobs into an
 *   organization export).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 * - `progress:progress_job.result_summary`: unbounded producer-defined
 *   `Record<string, unknown>` completion summary without a fixed reviewed leaf
 *   schema.
 * - `progress:progress_job.error_message`: unredacted runtime error text
 *   written by arbitrary background job producers.
 * - `progress:progress_job.error_stack`: internal server stack trace.
 * - `progress:progress_job.meta`: unbounded producer-defined
 *   `Record<string, unknown>` metadata bag and internal queue-recovery flags
 *   (such as `nonRestartable`) without a fixed reviewed leaf schema.
 *
 * External files audit:
 * - `progress` owns no out-of-database files, attachments, or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'progress:progress_job': {
        allowFields: [
          'id',
          'job_type',
          'name',
          'description',
          'status',
          'progress_percent',
          'processed_count',
          'total_count',
          'eta_seconds',
          'started_by_user_id',
          'started_at',
          'heartbeat_at',
          'finished_at',
          'cancellable',
          'cancelled_by_user_id',
          'cancel_requested_at',
          'parent_job_id',
          'partition_index',
          'partition_count',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
