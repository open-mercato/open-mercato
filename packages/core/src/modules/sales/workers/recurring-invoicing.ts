import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runSalesMaintenanceTenant } from '../database'
import {
  RECURRING_INVOICING_QUEUE,
  RECURRING_INVOICING_WORKER_ID,
  runRecurringInvoicing,
  type RecurringContainer,
} from '../lib/recurringInvoicing'

const logger = createLogger('sales').child({ component: 'recurring-invoicing-worker' })

type RecurringInvoicingJobPayload = {
  organizationId?: string
  tenantId?: string
  limit?: number
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: RecurringContainer
}

let followUpQueue: Queue<RecurringInvoicingJobPayload> | null = null

function resolveFollowUpQueue(): Queue<RecurringInvoicingJobPayload> {
  followUpQueue ??= createModuleQueue<RecurringInvoicingJobPayload>(RECURRING_INVOICING_QUEUE, { concurrency: 1 })
  return followUpQueue
}

export const metadata: WorkerMeta = {
  queue: RECURRING_INVOICING_QUEUE,
  id: RECURRING_INVOICING_WORKER_ID,
  concurrency: 1,
}

export default async function handle(job: QueuedJob<RecurringInvoicingJobPayload>, ctx: HandlerContext): Promise<void> {
  if (!ctx.container) throw new Error('[internal] Recurring invoicing requires the job container')
  const container = ctx.container
  const payload = job.payload ?? {}
  const result = await runRecurringInvoicing({
    container,
    runTenant: (scope, callback) => runSalesMaintenanceTenant(scope, container, callback),
    organizationId: payload.organizationId,
    tenantId: payload.tenantId,
    limit: payload.limit,
  })
  logger.info('Recurring invoicing run finished', { ...result })
  if (!result.limitReached) return
  try {
    await resolveFollowUpQueue().enqueue(payload)
  } catch (err) {
    logger.warn('Recurring invoicing follow-up run could not be queued; the next scheduled run continues', { err })
    reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_invoicing_followup_failed' })
  }
}
