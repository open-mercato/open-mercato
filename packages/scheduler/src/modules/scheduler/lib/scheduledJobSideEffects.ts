import type { AwilixContainer } from 'awilix'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ScheduledJob } from '../data/entities.js'

const logger = createLogger('scheduler')

export const SCHEDULED_JOB_CACHE_RESOURCE = 'scheduler.job'
export const SCHEDULED_JOB_INDEX_ENTITY_TYPE = 'scheduler:scheduled_job'

export type ScheduledJobWriteAction = 'created' | 'updated' | 'deleted'

type ScheduledJobIdentity = Pick<ScheduledJob, 'id' | 'organizationId' | 'tenantId'>

/**
 * Runs the side effects the `scheduler.jobs.*` CRUD commands get from the command bus
 * for schedule writes made outside a command (`SchedulerService`): drops the cached
 * `GET /api/scheduler/jobs` pages and keeps the query index in step with the row.
 * Best-effort — the database row stays the source of truth, so a failure is logged
 * and reported, never thrown back to the caller.
 */
export async function emitScheduledJobWriteSideEffects(
  container: AwilixContainer | undefined,
  action: ScheduledJobWriteAction,
  schedule: ScheduledJobIdentity,
  reason: string,
): Promise<void> {
  if (!container) return
  const identifiers = {
    id: schedule.id,
    organizationId: schedule.organizationId ?? null,
    tenantId: schedule.tenantId ?? null,
  }
  try {
    await invalidateCrudCache(container, SCHEDULED_JOB_CACHE_RESOURCE, identifiers, identifiers.tenantId, reason)
  } catch (error: unknown) {
    reportTelemetryError(error, { module: 'scheduler', code: 'scheduler.crud_cache_invalidation_failed' })
    logger.error('Failed to invalidate scheduled job list cache', { scheduleId: schedule.id, err: error })
  }
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = container.resolve<DataEngine>('dataEngine')
  } catch {
    dataEngine = null
  }
  if (!dataEngine) return
  try {
    await dataEngine.emitOrmEntityEvent({
      action,
      entity: schedule,
      identifiers,
      indexer: { entityType: SCHEDULED_JOB_INDEX_ENTITY_TYPE },
    })
  } catch (error: unknown) {
    reportTelemetryError(error, { module: 'scheduler', code: 'scheduler.query_index_sync_failed' })
    logger.error('Failed to sync scheduled job with the query index', { scheduleId: schedule.id, err: error })
  }
}
