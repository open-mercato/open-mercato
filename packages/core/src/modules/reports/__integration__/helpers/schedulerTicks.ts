import path from 'node:path'
import { createQueue } from '@open-mercato/queue'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'

/**
 * Scheduler ticks for the reports integration specs.
 *
 * The ephemeral app runs the queue workers but not the scheduler (`AUTO_SPAWN_SCHEDULER=false`). The specs
 * enqueue the tick the scheduler would send for the tenant (`setup.ts` registrations, payload `{ tenantId }`)
 * into the app's local queue and drain the queues it feeds. A scheduler running next to the app does no harm:
 * the execute, capture and refresh workers claim each due row once.
 */

const SCHEDULE_RUNNER_QUEUE = 'reports-schedule-runner'
const SCHEDULE_EXECUTE_QUEUE = 'reports-schedule-execute'
const SNAPSHOT_CAPTURE_QUEUE = 'reports-snapshot-capture'
const MATERIALIZE_REFRESH_QUEUE = 'reports-materialize-refresh'
const EXECUTIONS_PRUNE_QUEUE = 'reports-executions-prune'

function appQueueBaseDir(): string {
  const configured = process.env.QUEUE_BASE_DIR?.trim()
  if (configured) return configured
  const appRoot = process.env.OM_TEST_APP_ROOT?.trim() || path.resolve(process.cwd(), 'apps/mercato')
  return path.resolve(appRoot, '.mercato/queue')
}

async function enqueueTick(queueName: string, tenantId: string): Promise<void> {
  const queue = createQueue<Record<string, unknown>>(queueName, 'local', { baseDir: appQueueBaseDir() })
  try {
    await queue.enqueue({ tenantId })
  } finally {
    await queue.close()
  }
}

/** The tenant of a reports row (`reports_schedules`, `reports_snapshots`, `reports_materializations`, …). */
export async function reportsRowTenantId(table: string, id: string): Promise<string> {
  const result = await withClient((client) => client.query<{ tenant_id: string }>(`select tenant_id from ${table} where id = $1`, [id]))
  const tenantId = result.rows[0]?.tenant_id
  if (!tenantId) throw new Error(`[internal] no ${table} row ${id}`)
  return tenantId
}

/** One "Reports schedule runner" tick: enqueue the tenant's due schedules and snapshots, then run them. */
export async function tickScheduleRunner(tenantId: string): Promise<void> {
  await enqueueTick(SCHEDULE_RUNNER_QUEUE, tenantId)
  await drainIntegrationQueue(SCHEDULE_RUNNER_QUEUE)
  await drainIntegrationQueue(SCHEDULE_EXECUTE_QUEUE)
  await drainIntegrationQueue(SNAPSHOT_CAPTURE_QUEUE)
}

/** One "Reports materialisation refresh" tick: refresh the tenant's due materialised results. */
export async function tickMaterializeRefresh(tenantId: string): Promise<void> {
  await enqueueTick(MATERIALIZE_REFRESH_QUEUE, tenantId)
  await drainIntegrationQueue(MATERIALIZE_REFRESH_QUEUE)
}

/** One run of the daily "Reports executions prune" job for the tenant (executions, files, snapshot retention). */
export async function tickExecutionsPrune(tenantId: string): Promise<void> {
  await enqueueTick(EXECUTIONS_PRUNE_QUEUE, tenantId)
  await drainIntegrationQueue(EXECUTIONS_PRUNE_QUEUE)
}
