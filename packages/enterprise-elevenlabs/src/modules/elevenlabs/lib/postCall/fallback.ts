import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ElevenLabsConversation, ElevenLabsWebhookReceipt } from '../../data/entities'
import { isElevenLabsEnterpriseEnabled } from '../enterprise'
import { isActiveConversationStatus } from '../conversation-settings'
import type { PostCallFallbackJob } from '../queue'
import { HANDLED_POST_CALL_EVENTS } from './payload'
import { finalizeWithDeps, resolvePostCallDeps, type FinalizeFromRemoteResult, type PostCallDeps } from './finalize'

const logger = createLogger('elevenlabs').child({ component: 'post-call-fallback' })

/** Payload of the delayed `elevenlabs-post-call-fallback` job enqueued by the client-ended route (Phase 3). */
export const postCallFallbackPayloadSchema: z.ZodType<PostCallFallbackJob> = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  conversationId: z.string().uuid(),
})

export type PostCallFallbackResult =
  | { status: 'skipped'; reason: 'disabled' | 'invalid_payload' | 'unknown_conversation' | 'not_accepted' | 'webhook_received' | 'already_final' }
  | FinalizeFromRemoteResult

export async function runPostCallFallbackWithDeps(deps: PostCallDeps, rawPayload: unknown): Promise<PostCallFallbackResult> {
  const parsed = postCallFallbackPayloadSchema.safeParse(rawPayload)
  if (!parsed.success) return { status: 'skipped', reason: 'invalid_payload' }
  const scope = { tenantId: parsed.data.tenantId, organizationId: parsed.data.organizationId }
  const conversation = await findOneWithDecryption(
    deps.em,
    ElevenLabsConversation,
    { id: parsed.data.conversationId, ...scope },
    { fields: ['id', 'status', 'remoteConversationId', 'phoneCallId', 'tenantId', 'organizationId'] },
    scope,
  )
  if (!conversation) return { status: 'skipped', reason: 'unknown_conversation' }
  const remoteConversationId = conversation.remoteConversationId
  if (!remoteConversationId) return { status: 'skipped', reason: 'not_accepted' }
  const receipt = await findOneWithDecryption(deps.em, ElevenLabsWebhookReceipt, {
    remoteConversationId,
    eventType: { $in: [...HANDLED_POST_CALL_EVENTS] },
  })
  if (receipt) return { status: 'skipped', reason: 'webhook_received' }
  if (!isActiveConversationStatus(conversation.status) && conversation.phoneCallId) {
    return { status: 'skipped', reason: 'already_final' }
  }
  logger.info('post-call webhook missing; fetching the conversation', { conversationId: conversation.id })
  return finalizeWithDeps(deps, { ...scope, remoteConversationId, source: 'fallback' })
}

/**
 * Fallback for a lost post-call webhook: when the browser reported the end of the call and no webhook
 * receipt exists, fetch `GET /v1/convai/conversations/{id}` and finalize exactly as the webhook would.
 * Throws `PostCallNotReadyError` while ElevenLabs is still processing, so the delayed job retries.
 * Phase 3's `workers/post-call-fallback.ts` delegates here.
 */
export async function runPostCallFallback(container: AwilixContainer, rawPayload: unknown): Promise<PostCallFallbackResult> {
  if (!isElevenLabsEnterpriseEnabled()) return { status: 'skipped', reason: 'disabled' }
  return runPostCallFallbackWithDeps(resolvePostCallDeps(container), rawPayload)
}
