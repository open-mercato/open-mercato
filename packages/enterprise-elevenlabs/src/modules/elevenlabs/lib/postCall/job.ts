import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ElevenLabsWebhookReceipt, type ElevenLabsWebhookReceiptStatus } from '../../data/entities'
import { isElevenLabsEnterpriseEnabled } from '../enterprise'
import { CALL_INITIATION_FAILURE_EVENT, HANDLED_POST_CALL_EVENTS } from './payload'
import {
  PostCallPayloadError,
  finalizeConversationFromRemote,
  type FinalizeFromRemoteResult,
} from './finalize'

const logger = createLogger('elevenlabs').child({ component: 'post-call-job' })

export const postCallJobSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  conversationId: z.string().uuid(),
  remoteConversationId: z.string().min(1).max(200),
  eventType: z.enum(HANDLED_POST_CALL_EVENTS),
  failureReason: z.string().max(50).nullable(),
  receiptId: z.string().uuid(),
})
export type PostCallJob = z.infer<typeof postCallJobSchema>

async function markReceipt(container: AwilixContainer, payload: PostCallJob, status: ElevenLabsWebhookReceiptStatus): Promise<void> {
  const em = (container.resolve('em') as EntityManager).fork()
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const receipt = await findOneWithDecryption(em, ElevenLabsWebhookReceipt, { id: payload.receiptId, ...scope }, undefined, scope)
  if (!receipt) return
  receipt.status = status
  receipt.processedAt = new Date()
  await em.flush()
}

/**
 * Worker body of `elevenlabs-post-call`. Transient failures (the remote conversation still processing,
 * ElevenLabs unavailable, a workflow delivery failure) are rethrown so the queue retries: every step of
 * `finalizeConversationFromRemote` is idempotent. A payload that can never be used marks the receipt
 * `failed` and stops.
 */
export async function processPostCallJob(container: AwilixContainer, rawPayload: unknown): Promise<FinalizeFromRemoteResult | null> {
  if (!isElevenLabsEnterpriseEnabled()) return null
  const parsed = postCallJobSchema.safeParse(rawPayload)
  if (!parsed.success) {
    logger.warn('dropping malformed post-call job')
    return null
  }
  const payload = parsed.data
  try {
    const result = await finalizeConversationFromRemote(container, {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      remoteConversationId: payload.remoteConversationId,
      source: 'webhook',
      payload: payload.eventType === CALL_INITIATION_FAILURE_EVENT
        ? { type: CALL_INITIATION_FAILURE_EVENT, failureReason: payload.failureReason }
        : undefined,
    })
    await markReceipt(container, payload, result.status === 'ignored' ? 'ignored' : 'processed')
    return result
  } catch (error) {
    if (error instanceof PostCallPayloadError) {
      logger.warn('post-call conversation unusable', { conversationId: payload.conversationId })
      await markReceipt(container, payload, 'failed')
      return null
    }
    logger.warn('post-call job failed; will retry', { conversationId: payload.conversationId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.post_call_job_failed' })
    throw error
  }
}
