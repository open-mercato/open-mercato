import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Queue } from '@open-mercato/queue'
import { isQueuePublicationTimeoutError } from '@open-mercato/queue/publication'
import type { ProgressService, ProgressServiceContext } from '../../progress/lib/progressService'

const logger = createLogger('catalog')

export const CATALOG_BULK_ENQUEUE_TIMEOUT_MS = 10_000

export type EnqueueBulkJobResult =
  | { ok: true }
  | { ok: false; outcomeUncertain: boolean; message: string }

type EnqueueBulkJobInput = {
  queueName: string
  jobType?: string
  getQueue: (name: string) => Pick<Queue<Record<string, unknown>>, 'enqueue'>
  payload: Record<string, unknown> & { progressJobId: string }
  progressService: ProgressService
  progressContext: ProgressServiceContext
  failureMessage: string
  uncertainFailureMessage: string
  timeoutMs?: number
}

export async function enqueueBulkJob({
  queueName,
  jobType,
  getQueue,
  payload,
  progressService,
  progressContext,
  failureMessage,
  uncertainFailureMessage,
  timeoutMs = CATALOG_BULK_ENQUEUE_TIMEOUT_MS,
}: EnqueueBulkJobInput): Promise<EnqueueBulkJobResult> {
  try {
    await getQueue(queueName).enqueue(payload, { timeoutMs, ...(jobType ? { jobType } : {}) })
    return { ok: true }
  } catch (enqueueError) {
    const outcomeUncertain = isQueuePublicationTimeoutError(enqueueError)
    const message = outcomeUncertain ? uncertainFailureMessage : failureMessage
    const context = { queueName, progressJobId: payload.progressJobId, outcomeUncertain }
    try {
      const failedJob = await progressService.failJob(
        payload.progressJobId,
        {
          errorMessage: message,
          nonRestartable: true,
          onlyFromPending: true,
          meta: { enqueueOutcome: outcomeUncertain ? 'uncertain' : 'failed' },
        },
        progressContext,
      )
      if (failedJob?.status === 'running' || failedJob?.status === 'completed') {
        logger.warn('Catalog bulk job already started before enqueue timeout could fence it; returning accepted', {
          ...context,
          status: failedJob.status,
          err: enqueueError,
        })
        return { ok: true }
      }
    } catch (failError) {
      logger.error('Catalog bulk job could not be queued', { ...context, err: enqueueError })
      getTelemetryRuntime()?.reportError(enqueueError, {
        module: 'catalog',
        code: outcomeUncertain ? 'catalog.bulk_enqueue_timed_out' : 'catalog.bulk_enqueue_failed',
        attributes: context,
      })
      logger.error('Could not fail the orphaned catalog progress job', { ...context, err: failError })
      getTelemetryRuntime()?.reportError(failError, {
        module: 'catalog',
        code: 'catalog.bulk_fail_job_failed',
        attributes: context,
      })
      // The non-restartable guard was not persisted, so avoid promising the user the job will not run.
      return { ok: false, outcomeUncertain, message: failureMessage }
    }
    logger.error(
      outcomeUncertain
        ? 'Catalog bulk job enqueue timed out; outcome is uncertain and late delivery will be skipped'
        : 'Catalog bulk job could not be queued',
      { ...context, err: enqueueError },
    )
    getTelemetryRuntime()?.reportError(enqueueError, {
      module: 'catalog',
      code: outcomeUncertain ? 'catalog.bulk_enqueue_timed_out' : 'catalog.bulk_enqueue_failed',
      attributes: context,
    })
    return { ok: false, outcomeUncertain, message }
  }
}
