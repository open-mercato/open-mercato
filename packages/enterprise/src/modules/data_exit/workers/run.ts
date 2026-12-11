import type { AwilixContainer } from 'awilix'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DATA_EXIT_RUN_QUEUE } from '../lib/constants'
import { createRunWorkerDeps, enqueueDataExitRun, type DataExitRunJobPayload } from '../lib/runService'
import { processDataExitRun } from '../lib/runWorker'
import { createRunLifecycleHooks } from '../lib/runHooks'

export const DATA_EXIT_DEFER_DELAY_MS = 60_000

export const metadata: WorkerMeta = {
  queue: DATA_EXIT_RUN_QUEUE,
  id: 'data_exit:run',
  concurrency: 1,
}

export default async function handle(job: QueuedJob<DataExitRunJobPayload>, _ctx: JobContext): Promise<void> {
  const runId = job.payload?.runId
  if (typeof runId !== 'string' || runId.length === 0) return
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  const outcome = await processDataExitRun(runId, createRunWorkerDeps(container, createRunLifecycleHooks(container)))
  if (outcome.outcome === 'deferred') await enqueueDataExitRun(runId, DATA_EXIT_DEFER_DELAY_MS)
}
