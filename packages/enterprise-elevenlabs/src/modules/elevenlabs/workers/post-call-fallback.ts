import { z } from 'zod'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ServiceResolver } from '../lib/conversation-service'
import { ELEVENLABS_QUEUES, type PostCallFallbackJob } from '../lib/queue'

const logger = createLogger('elevenlabs').child({ component: 'post-call-fallback' })

export const metadata: WorkerMeta = {
  queue: ELEVENLABS_QUEUES.postCallFallback,
  id: 'elevenlabs:post-call-fallback',
  concurrency: 5,
}

const payloadSchema = z.object({
  conversationId: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
})

/**
 * PHASE 4 STUB. Enqueued 2 minutes after the browser reports the end of a call
 * (`POST /api/elevenlabs/conversations/{id}/client-ended`). Phase 4 replaces the body: when the
 * post-call webhook has not settled the conversation yet, fetch `GET /v1/convai/conversations/{id}`
 * and finalize it like the webhook worker. At merge the default handler calls `runPostCallFallback`
 * from `../lib/postCall/fallback` with the same `{ tenantId, organizationId, conversationId }` payload.
 */
export async function runPostCallFallback(_container: ServiceResolver, payload: PostCallFallbackJob): Promise<void> {
  logger.info('post-call fallback is not implemented yet (Phase 4)', { conversationId: payload.conversationId })
}

export default async function handle(job: QueuedJob<Record<string, unknown>>, ctx: JobContext & ServiceResolver): Promise<void> {
  const parsed = payloadSchema.safeParse(job.payload)
  if (!parsed.success) {
    logger.warn('post-call fallback job with an invalid payload dropped')
    return
  }
  await runPostCallFallback(ctx, parsed.data)
}
