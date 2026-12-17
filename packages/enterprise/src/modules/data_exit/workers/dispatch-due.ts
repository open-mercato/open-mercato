import type { AwilixContainer } from 'awilix'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DATA_EXIT_DISPATCH_QUEUE } from '../lib/constants'
import { runDispatchSweep } from '../lib/sweepService'

export const metadata: WorkerMeta = {
  queue: DATA_EXIT_DISPATCH_QUEUE,
  id: 'data_exit:dispatch-due',
  concurrency: 1,
}

export default async function handle(_job: QueuedJob<Record<string, unknown>>, _ctx: JobContext): Promise<void> {
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  await runDispatchSweep(container)
}
