import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Queue } from '@open-mercato/queue'
import type { ProgressService, ProgressServiceContext } from '../../progress/lib/progressService'

const logger = createLogger('catalog')

type EnqueueBulkJobInput = {
  queue: Pick<Queue<Record<string, unknown>>, 'name' | 'enqueue'>
  payload: Record<string, unknown> & { progressJobId: string }
  progressService: ProgressService
  progressContext: ProgressServiceContext
  failureMessage: string
}

export async function enqueueBulkJob({
  queue,
  payload,
  progressService,
  progressContext,
  failureMessage,
}: EnqueueBulkJobInput): Promise<boolean> {
  try {
    await queue.enqueue(payload)
    return true
  } catch (enqueueError) {
    const context = { queueName: queue.name, progressJobId: payload.progressJobId }
    logger.error('Catalog bulk job could not be queued', { ...context, err: enqueueError })
    getTelemetryRuntime()?.reportError(enqueueError, {
      module: 'catalog',
      code: 'catalog.bulk_enqueue_failed',
      attributes: context,
    })
    try {
      await progressService.failJob(payload.progressJobId, { errorMessage: failureMessage }, progressContext)
    } catch (failError) {
      logger.error('Could not fail the orphaned catalog progress job', { ...context, err: failError })
      getTelemetryRuntime()?.reportError(failError, {
        module: 'catalog',
        code: 'catalog.bulk_fail_job_failed',
        attributes: context,
      })
    }
    return false
  }
}
