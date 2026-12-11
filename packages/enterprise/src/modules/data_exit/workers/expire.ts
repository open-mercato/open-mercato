import type { AwilixContainer } from 'awilix'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DATA_EXIT_EXPIRE_QUEUE } from '../lib/constants'
import { runDispatchSweep, runExpireSweep } from '../lib/sweepService'

export const metadata: WorkerMeta = {
  queue: DATA_EXIT_EXPIRE_QUEUE,
  id: 'data_exit:expire',
  concurrency: 1,
}

export default async function handle(_job: QueuedJob<Record<string, unknown>>, _ctx: JobContext): Promise<void> {
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  await runExpireSweep(container)
  await runDispatchSweep(container)
}
