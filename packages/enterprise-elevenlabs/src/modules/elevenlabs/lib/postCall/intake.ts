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
  onVerified?: (scope: IntegrationScope) => Promise<Response | null>
}

export type PostCallIntakeOutcome =
  | { kind: 'accepted'; receiptId: string; conversationId: string; requeued: boolean }
  | { kind: 'duplicate'; receiptId: string }
  | { kind: 'ignored'; reason: 'unknown_conversation' | 'unsupported_event' | 'integration_disabled' }
  | { kind: 'invalid_payload' }
  | { kind: 'unverified'; reason: PostCallSignatureFailure | 'route_key_mismatch' }
  | { kind: 'rate_limited'; response: Response }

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

type SignatureRejection = { ok: false; reason: PostCallSignatureFailure | 'route_key_mismatch' }
type SignatureCheck = { ok: true } | SignatureRejection

/**
 * Verifies a delivery against one credential set: the route key must belong to it (derived from its
 * current API key or stored at webhook registration), then the HMAC must match its current secret or
 * the previous one within the rotation grace window.
 */
async function verifyForScope(
  deps: PostCallIntakeDeps,
  scope: IntegrationScope,
  request: { routeKey: string; rawBody: string; signatureHeader: string },
  now: Date,
): Promise<SignatureCheck> {
  const credentials = await readElevenLabsCredentials(deps.credentialsService, scope)
  const runtime = await readRuntimeState(deps.credentialsService, scope)
  if (!matchesCredentialRouteKey(request.routeKey, [credentialRouteKeyFor(credentials), runtime.postCallWebhookRouteKey])) {
    return { ok: false, reason: 'route_key_mismatch' }
  }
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
  return verification.ok ? { ok: true } : { ok: false, reason: verification.reason }
}

function sameScope(left: IntegrationScope, right: IntegrationScope): boolean {
  return left.tenantId === right.tenantId && left.organizationId === right.organizationId
}

/**
 * Post-call intake. The route already matched the route key against `elevenlabs_webhook_route_keys`
 * (`routeScope` = the credential set registered for it) before reading the body. The delivery is
 * verified against that credential set first, so nothing about stored conversations is revealed to an
 * unsigned caller: an unknown conversation, an unsupported event and a bad signature all answer
 * `unverified` unless the signature verified. Only then does the stored conversation fix the tenant and
 * organization; when it belongs to another credential set sharing the route key (tenants on one
 * ElevenLabs workspace), the delivery must also verify against that conversation's own credential set.
 * At most two credential sets are read per request.
 */
export async function receivePostCallWebhook(
  deps: PostCallIntakeDeps,
  request: { routeKey: string; routeScope: IntegrationScope; rawBody: string; signatureHeader: string | null },
): Promise<PostCallIntakeOutcome> {
  const signatureHeader = request.signatureHeader?.trim()
  if (!signatureHeader) return { kind: 'unverified', reason: 'missing' }
  const now = deps.now?.() ?? new Date()
  const signed = { routeKey: request.routeKey, rawBody: request.rawBody, signatureHeader }
  const routeCheck = await verifyForScope(deps, request.routeScope, signed, now)
  const unverified = (check: SignatureRejection): PostCallIntakeOutcome => ({ kind: 'unverified', reason: check.reason })

  const envelope = postCallEnvelopeSchema.safeParse(parseJson(request.rawBody))
  if (!envelope.success) {
    if (!routeCheck.ok) return unverified(routeCheck)
    const limited = await deps.onVerified?.(request.routeScope)
    return limited ? { kind: 'rate_limited', response: limited } : { kind: 'invalid_payload' }
  }
  const eventType = envelope.data.type
  if (!isHandledPostCallEvent(eventType)) {
    if (!routeCheck.ok) return unverified(routeCheck)
    const limited = await deps.onVerified?.(request.routeScope)
    return limited ? { kind: 'rate_limited', response: limited } : { kind: 'ignored', reason: 'unsupported_event' }
  }
  const remoteConversationId = envelope.data.data.conversation_id.trim()

  const conversation = await findOneWithDecryption(
    deps.em,
    ElevenLabsConversation,
    { remoteConversationId },
    { fields: ['id', 'tenantId', 'organizationId', 'remoteConversationId'] },
  )
  if (!conversation) {
    if (!routeCheck.ok) return unverified(routeCheck)
    const limited = await deps.onVerified?.(request.routeScope)
    return limited ? { kind: 'rate_limited', response: limited } : { kind: 'ignored', reason: 'unknown_conversation' }
  }
  const scope: IntegrationScope = { tenantId: conversation.tenantId, organizationId: conversation.organizationId }
  const check = sameScope(scope, request.routeScope) ? routeCheck : await verifyForScope(deps, scope, signed, now)
  if (!check.ok) return unverified(check)
  const limited = await deps.onVerified?.(scope)
  if (limited) return { kind: 'rate_limited', response: limited }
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
