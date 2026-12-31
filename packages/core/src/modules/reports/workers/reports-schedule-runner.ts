import type { EntityManager } from '@mikro-orm/postgresql'
import { ReportSchedule, ReportSnapshot } from '../data/entities'
import {
  REPORTS_SCHEDULE_RUNNER_QUEUE,
  getScheduleExecuteQueue,
  getSnapshotCaptureQueue,
  readJobTenantId,
  type ScheduleExecuteJob,
  type SnapshotCaptureJob,
} from '../lib/queues'

export const metadata = {
  queue: REPORTS_SCHEDULE_RUNNER_QUEUE,
  id: 'reports:schedule-runner',
  concurrency: 1,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Schedule runner — fires every `OM_REPORTS_SCHEDULE_TICK_S` seconds (registered
 * per tenant with the scheduler in `setup.ts`, payload `{ tenantId }`) and
 * looks up enabled schedules whose `next_run_at` is past due. Each due
 * schedule is enqueued into `reports-schedule-execute` for processing.
 *
 * Idempotency: the runner does NOT mutate `next_run_at` itself. The
 * `schedule-execute` worker advances the watermark after running so a
 * retried runner tick simply re-enqueues the same job (which the execute
 * worker dedupes via the `scheduleId + paramsHash` rule from the spec).
 *
 * The same tick enqueues due reporting snapshots (spec 8) into
 * `reports-snapshot-capture`, which claims `next_run_at` the same way.
 */
export default async function handle(job: { payload: unknown }, ctx: HandlerContext): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  const queue = getScheduleExecuteQueue()
  const now = new Date()
  const tenantId = readJobTenantId(job)

  const due = await em.find(
    ReportSchedule,
    {
      ...(tenantId ? { tenantId } : {}),
      enabled: true,
      deletedAt: null,
      nextRunAt: { $lte: now },
    } as Record<string, unknown>,
    { limit: 200, orderBy: { nextRunAt: 'ASC' } },
  )

  for (const schedule of due) {
    const job: ScheduleExecuteJob = {
      scheduleId: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      runAt: now.toISOString(),
    }
    await queue.enqueue(job)
  }

  const dueSnapshots = await em.find(
    ReportSnapshot,
    {
      ...(tenantId ? { tenantId } : {}),
      enabled: true,
      deletedAt: null,
      nextRunAt: { $lte: now },
    } as Record<string, unknown>,
    { limit: 200, orderBy: { nextRunAt: 'ASC' } },
  )
  if (!dueSnapshots.length) return
  const snapshotQueue = getSnapshotCaptureQueue()
  for (const snapshot of dueSnapshots) {
    const captureJob: SnapshotCaptureJob = {
      snapshotId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      runAt: now.toISOString(),
    }
    await snapshotQueue.enqueue(captureJob)
  }
}
