import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ElevenLabsConversation } from '../data/entities'
import { getConversationJobEnqueuer } from '../commands/conversations'
import { completeRun, markMissed, type ServiceResolver } from '../lib/conversation-service'
import { ELEVENLABS_POST_CALL_FALLBACK_DELAY_MS, ELEVENLABS_SETTLEMENT_GRACE_SECONDS } from '../lib/conversation-settings'
import { ELEVENLABS_QUEUES, type RingTimeoutJob } from '../lib/queue'

const logger = createLogger('elevenlabs').child({ component: 'ring-timeout' })

export const metadata: WorkerMeta = {
  queue: ELEVENLABS_QUEUES.ringTimeout,
  id: 'elevenlabs:ring-timeout',
  concurrency: 5,
}

const payloadSchema = z.object({
  conversationId: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
})

/** A job that fires more than this early (clock skew, a queue without delays) is re-scheduled. */
const EARLY_TOLERANCE_MS = 1000

export type RingTimeoutOutcome = 'missed' | 'resettled' | 'skipped' | 'rescheduled' | 'not_found'

/**
 * Ring timeout: a conversation still `requested` at its ring deadline becomes `missed` and its AO
 * run completes with outcome `missed`. A retryable AO settlement failure fails the job, and the queue
 * retry finds the conversation already `missed` and settles the run again (`complete()` is idempotent
 * per run). For answered calls the existing timer schedules a second chance to recover a missing
 * webhook before run expiry, independently of the browser reporting the end of the call.
 */
export async function runRingTimeout(container: ServiceResolver, payload: RingTimeoutJob, now: Date = new Date()): Promise<RingTimeoutOutcome> {
  const em = container.resolve<EntityManager>('em').fork()
  const conversation = await findOneWithDecryption(
    em,
    ElevenLabsConversation,
    { id: payload.conversationId, tenantId: payload.tenantId, organizationId: payload.organizationId },
    undefined,
    { tenantId: payload.tenantId, organizationId: payload.organizationId },
  )
  if (!conversation) return 'not_found'
  if (conversation.status === 'missed') {
    await completeRun(container, conversation.agentRunId, 'missed')
    return 'resettled'
  }
  if (conversation.status === 'in_progress' || conversation.status === 'ending') {
    const callEnd = conversation.endedAt?.getTime() ?? conversation.deadlineAt.getTime() - ELEVENLABS_SETTLEMENT_GRACE_SECONDS * 1000
    const delayMs = Math.max(0, callEnd + ELEVENLABS_POST_CALL_FALLBACK_DELAY_MS - now.getTime())
    const source = conversation.status === 'ending' ? 'client' : 'timeout'
    await getConversationJobEnqueuer().enqueuePostCallFallback(payload, delayMs, source)
    return 'rescheduled'
  }
  if (conversation.status !== 'requested') return 'skipped'
  const remainingMs = conversation.deadlineAt.getTime() - now.getTime()
  if (remainingMs > EARLY_TOLERANCE_MS) {
    await getConversationJobEnqueuer().enqueueRingTimeout(payload, remainingMs)
    return 'rescheduled'
  }
  return markMissed(container, conversation, { settlement: 'throw' })
}

export default async function handle(job: QueuedJob<Record<string, unknown>>, ctx: JobContext & ServiceResolver): Promise<void> {
  const parsed = payloadSchema.safeParse(job.payload)
  if (!parsed.success) {
    logger.warn('ring-timeout job with an invalid payload dropped')
    return
  }
  const outcome = await runRingTimeout(ctx, parsed.data)
  logger.debug('ring-timeout processed', { conversationId: parsed.data.conversationId, outcome })
}
