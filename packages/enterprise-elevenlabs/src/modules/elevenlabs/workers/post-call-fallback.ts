import type { AwilixContainer } from 'awilix'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runPostCallFallback } from '../lib/postCall/fallback'
import { ELEVENLABS_QUEUES, type PostCallFallbackJob } from '../lib/queue'

const logger = createLogger('elevenlabs').child({ component: 'post-call-fallback' })

export const metadata: WorkerMeta = {
  queue: ELEVENLABS_QUEUES.postCallFallback,
  id: 'elevenlabs:post-call-fallback',
  concurrency: 5,
}

/**
 * Enqueued 2 minutes after the browser reports the end of a call
 * (`POST /api/elevenlabs/conversations/{id}/client-ended`). When the post-call webhook has not arrived,
 * fetches the conversation from ElevenLabs and finalizes it like the webhook worker
 * (`lib/postCall/fallback.ts`). `PostCallNotReadyError` propagates so the job retries.
 */
export default async function handle(job: QueuedJob<PostCallFallbackJob>, _ctx: JobContext): Promise<void> {
  const container = (await createRequestContainer()) as AwilixContainer
  const result = await runPostCallFallback(container, job.payload)
  if (result.status === 'skipped' && result.reason === 'invalid_payload') {
    logger.warn('post-call fallback job with an invalid payload dropped')
  }
}
