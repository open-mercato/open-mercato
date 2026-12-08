import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  QUOTE_VIEW_RETENTION_QUEUE,
  runQuoteViewRetentionJob,
  type QuoteViewRetentionPayload,
} from '../lib/quoteViewRetention'

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

const logger = createLogger('sales').child({ component: 'quote-view-retention' })

export const metadata: WorkerMeta = {
  queue: QUOTE_VIEW_RETENTION_QUEUE,
  id: 'sales:quote-view-retention',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<QuoteViewRetentionPayload>,
  ctx: HandlerContext,
): Promise<void> {
  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    await runQuoteViewRetentionJob(job.payload, { em, container: ctx })
  } catch (error) {
    logger.error('sales.quote_view.retention_failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'sales', code: 'sales.quote_view_retention_failed' })
    throw error
  }
}
