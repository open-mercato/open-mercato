import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { ElevenLabsConversation, ElevenLabsWebhookReceipt } from '../../data/entities'
import {
  acceptedSecrets,
  credentialRouteKeyFor,
  readElevenLabsCredentials,
  readRuntimeState,
  type ElevenLabsCredentialsStore,
} from '../credentials'
import { constantTimeEquals } from '../route-keys'
import { isHandledPostCallEvent, postCallEnvelopeSchema, type HandledPostCallEvent } from './payload'
import { verifyPostCallSignature, type PostCallSignatureFailure } from './signature'

/** Job payload of `elevenlabs-post-call`: ids and safe codes only, never transcript text. */
export type PostCallJobPayload = {
  tenantId: string
  organizationId: string
  conversationId: string
  remoteConversationId: string
  eventType: HandledPostCallEvent
  failureReason: string | null
  receiptId: string
}

export type PostCallIntakeDeps = {
  em: EntityManager
  credentialsService: Pick<ElevenLabsCredentialsStore, 'getRaw'>
  isIntegrationEnabled: (scope: IntegrationScope) => Promise<boolean>
  enqueue: (job: PostCallJobPayload) => Promise<void>
  now?: () => Date
}

export type PostCallIntakeOutcome =
  | { kind: 'accepted'; receiptId: string; conversationId: string; requeued: boolean }
  | { kind: 'duplicate'; receiptId: string }
  | { kind: 'ignored'; reason: 'unknown_conversation' | 'unsupported_event' | 'integration_disabled' }
  | { kind: 'invalid_payload' }
  | { kind: 'unverified'; reason: PostCallSignatureFailure | 'route_key_mismatch' }

const FAILURE_REASON_PATTERN = /^[a-z][a-z0-9_-]{0,49}$/

function safeFailureReason(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase()
  return trimmed && FAILURE_REASON_PATTERN.test(trimmed) ? trimmed : null
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody)
  } catch {
    return null
  }
}

/**
 * Route keys valid for one credential set: the one derived from the current API key and the one stored
 * when the workspace webhook was registered (the webhook URL in ElevenLabs keeps it after a key rotation).
 */
export function matchesCredentialRouteKey(routeKey: string, candidates: Array<string | null | undefined>): boolean {
  let matched = false
  for (const candidate of candidates) {
    if (candidate && constantTimeEquals(candidate, routeKey)) matched = true
  }
  return matched
}

/**
 * Post-call intake. The body is untrusted until the signature verifies; before that it is used only to
 * look up the stored conversation by its ElevenLabs id (unique, indexed). That conversation fixes the
 * tenant and organization, so exactly one credential set is read and decrypted per request — no scan of
 * other tenants' credentials, and no extra route-key index table. The route key must belong to that
 * credential set, then the HMAC is checked against its current and previous secret.
 */
export async function receivePostCallWebhook(
  deps: PostCallIntakeDeps,
  request: { routeKey: string; rawBody: string; signatureHeader: string | null },
): Promise<PostCallIntakeOutcome> {
  if (!request.signatureHeader?.trim()) return { kind: 'unverified', reason: 'missing' }
  const envelope = postCallEnvelopeSchema.safeParse(parseJson(request.rawBody))
  if (!envelope.success) return { kind: 'invalid_payload' }
  const eventType = envelope.data.type
  if (!isHandledPostCallEvent(eventType)) return { kind: 'ignored', reason: 'unsupported_event' }
  const remoteConversationId = envelope.data.data.conversation_id.trim()

  const conversation = await findOneWithDecryption(
    deps.em,
    ElevenLabsConversation,
    { remoteConversationId },
    { fields: ['id', 'tenantId', 'organizationId', 'remoteConversationId'] },
  )
  if (!conversation) return { kind: 'ignored', reason: 'unknown_conversation' }
  const scope: IntegrationScope = { tenantId: conversation.tenantId, organizationId: conversation.organizationId }

  const credentials = await readElevenLabsCredentials(deps.credentialsService, scope)
  const runtime = await readRuntimeState(deps.credentialsService, scope)
  if (!matchesCredentialRouteKey(request.routeKey, [credentialRouteKeyFor(credentials), runtime.postCallWebhookRouteKey])) {
    return { kind: 'unverified', reason: 'route_key_mismatch' }
  }
  const now = deps.now?.() ?? new Date()
  const verification = verifyPostCallSignature({
    rawBody: request.rawBody,
    header: request.signatureHeader,
    secrets: acceptedSecrets(
      credentials.postCallWebhookSecret,
      runtime.postCallWebhookSecretPrevious,
      runtime.postCallWebhookSecretRotatedAt,
      now,
    ),
    now,
  })
  if (!verification.ok) return { kind: 'unverified', reason: verification.reason }
  if (!(await deps.isIntegrationEnabled(scope))) return { kind: 'ignored', reason: 'integration_disabled' }

  const failureReason = eventType === 'call_initiation_failure' ? safeFailureReason(envelope.data.data.failure_reason) : null
  const job = (receiptId: string): PostCallJobPayload => ({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    conversationId: conversation.id,
    remoteConversationId,
    eventType,
    failureReason,
    receiptId,
  })

  const existing = await findOneWithDecryption(deps.em, ElevenLabsWebhookReceipt, { remoteConversationId, eventType })
  if (existing) {
    if (existing.status !== 'received') return { kind: 'duplicate', receiptId: existing.id }
    await deps.enqueue(job(existing.id))
    return { kind: 'accepted', receiptId: existing.id, conversationId: conversation.id, requeued: true }
  }

  const receipt = deps.em.create(ElevenLabsWebhookReceipt, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    remoteConversationId,
    eventType,
    receivedAt: now,
    status: 'received',
  })
  try {
    await deps.em.persist(receipt).flush()
  } catch (error) {
    if (error instanceof UniqueConstraintViolationException) {
      deps.em.clear()
      const winner = await findOneWithDecryption(deps.em, ElevenLabsWebhookReceipt, { remoteConversationId, eventType })
      return { kind: 'duplicate', receiptId: winner?.id ?? '' }
    }
    throw error
  }
  try {
    await deps.enqueue(job(receipt.id))
  } catch (error) {
    await deps.em.remove(receipt).flush()
    throw error
  }
  return { kind: 'accepted', receiptId: receipt.id, conversationId: conversation.id, requeued: false }
}
