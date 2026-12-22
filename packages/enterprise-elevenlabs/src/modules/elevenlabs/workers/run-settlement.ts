import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ElevenLabsConversation } from '../data/entities'
import { completeRun, settlementOutcomeOf, type ServiceResolver } from '../lib/conversation-service'
import { ELEVENLABS_QUEUES, type RunSettlementJob } from '../lib/queue'

const logger = createLogger('elevenlabs').child({ component: 'run-settlement' })

export const metadata: WorkerMeta = {
  queue: ELEVENLABS_QUEUES.runSettlement,
  id: 'elevenlabs:run-settlement',
  concurrency: 5,
}

const payloadSchema = z.object({
  conversationId: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
})

export type RunSettlementOutcome = 'settled' | 'skipped' | 'not_found'

/**
 * Retries the AO settlement of a `declined` or `missed` conversation after a request path hit a
 * retryable AO failure. The outcome comes from the stored conversation, never from the job. A
 * retryable failure propagates so the queue retries the job; `complete()` on a settled run is a no-op.
 */
export async function runRunSettlement(container: ServiceResolver, payload: RunSettlementJob): Promise<RunSettlementOutcome> {
  const em = container.resolve<EntityManager>('em').fork()
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const conversation = await findOneWithDecryption(em, ElevenLabsConversation, { id: payload.conversationId, ...scope }, undefined, scope)
  if (!conversation) return 'not_found'
  const outcome = settlementOutcomeOf(conversation.status)
  if (!outcome || !conversation.agentRunId) return 'skipped'
  await completeRun(container, conversation.agentRunId, outcome)
  return 'settled'
}

export default async function handle(job: QueuedJob<Record<string, unknown>>, ctx: JobContext & ServiceResolver): Promise<void> {
  const parsed = payloadSchema.safeParse(job.payload)
  if (!parsed.success) {
    logger.warn('run-settlement job with an invalid payload dropped')
    return
  }
  const outcome = await runRunSettlement(ctx, parsed.data)
  logger.debug('run-settlement processed', { conversationId: parsed.data.conversationId, outcome })
}
