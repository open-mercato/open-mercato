import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { ELEVENLABS_POST_CALL_QUEUE } from './constants'
import type { PostCallJobPayload } from './intake'

let postCallQueue: Queue<PostCallJobPayload> | null = null

/**
 * Post-call jobs are I/O bound (one ElevenLabs fetch plus a few commands). Default concurrency 2 keeps the
 * worker within the DB connection budget; `OM_ELEVENLABS_POST_CALL_CONCURRENCY` raises it (max 10).
 */
export function resolvePostCallConcurrency(): number {
  return Math.min(10, parseNumberWithDefault(process.env.OM_ELEVENLABS_POST_CALL_CONCURRENCY, 2, { min: 1, integer: true }))
}

export function getPostCallQueue(): Queue<PostCallJobPayload> {
  if (!postCallQueue) {
    postCallQueue = createModuleQueue<PostCallJobPayload>(ELEVENLABS_POST_CALL_QUEUE, {
      concurrency: resolvePostCallConcurrency(),
      attempts: 5,
    })
  }
  return postCallQueue
}

export async function enqueuePostCallJob(job: PostCallJobPayload): Promise<void> {
  await getPostCallQueue().enqueue(job)
}
