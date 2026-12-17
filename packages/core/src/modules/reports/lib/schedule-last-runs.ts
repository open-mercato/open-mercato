import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'

export type ScheduleLastRun = {
  /** Status of the schedule's latest execution (`completed`, `skipped` (alert not met), `failed`, `running`, ...). */
  status: string
  /** Failure code of that execution (`report_access_denied`, ...), null when it did not fail. */
  errorCode: string | null
}

type LastRunRow = { schedule_id: string; status: string; error_text: string | null }

/**
 * Outcome of the latest execution of each schedule, in one query
 * (`DISTINCT ON (schedule_id)` over the `schedule_id` index), keyed by schedule id.
 */
export async function loadScheduleLastRuns(
  em: EntityManager,
  scheduleIds: readonly string[],
  scope: { tenantId: string; organizationId: string },
): Promise<Map<string, ScheduleLastRun>> {
  const out = new Map<string, ScheduleLastRun>()
  if (!scheduleIds.length) return out
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
  const rows = (await db
    .selectFrom('reports_executions')
    .distinctOn('schedule_id')
    .select(['schedule_id', 'status', 'error_text'])
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', '=', scope.organizationId)
    .where('schedule_id', 'in', [...scheduleIds])
    .orderBy('schedule_id', 'asc')
    .orderBy('created_at', 'desc')
    .execute()) as LastRunRow[]
  for (const row of rows) {
    out.set(row.schedule_id, { status: row.status, errorCode: row.status === 'failed' ? row.error_text ?? null : null })
  }
  return out
}
