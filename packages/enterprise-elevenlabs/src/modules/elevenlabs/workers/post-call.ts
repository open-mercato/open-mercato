import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { ELEVENLABS_POST_CALL_QUEUE } from '../lib/postCall/constants'
import type { PostCallJobPayload } from '../lib/postCall/intake'
import { processPostCallJob } from '../lib/postCall/job'
import { resolvePostCallConcurrency } from '../lib/postCall/queue'

export const metadata: WorkerMeta = {
  queue: ELEVENLABS_POST_CALL_QUEUE,
  id: 'elevenlabs:post-call',
  concurrency: resolvePostCallConcurrency(),
}

export default async function handle(job: QueuedJob<PostCallJobPayload>, _ctx: JobContext): Promise<void> {
  const container = (await createRequestContainer()) as AwilixContainer
  await processPostCallJob(container, job.payload)
}
