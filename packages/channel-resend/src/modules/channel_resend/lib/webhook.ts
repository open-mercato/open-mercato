import { verifyWebhookSignature } from '@open-mercato/shared/lib/webhooks'
import type {
  ChannelDeliveryStatus,
  ChannelDeliveryStatusUpdate,
  InboundMessage,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'

/**
 * Resend delivery webhooks.
 *
 * Resend signs webhooks with Svix, which is the Standard Webhooks scheme: HMAC-SHA256 over
 * `${id}.${timestamp}.${body}` with the `whsec_` signing secret, sent in `svix-id`, `svix-timestamp` and
 * `svix-signature` (the `webhook-*` names are accepted too). Verification goes through the shared
 * Standard Webhooks verifier, which compares in constant time and rejects timestamps outside a 5 minute
 * window.
 *
 * Fail-closed, as the `ChannelAdapter.verifyWebhook` contract requires: a channel without a webhook
 * signing secret, a missing header or a bad signature throws, so the generic webhook route never pins
 * an unsigned request to a tenant.
 */

const RESEND_DELIVERY_STATUS: Record<string, ChannelDeliveryStatus> = {
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.delivery_delayed': 'delayed',
  'email.failed': 'failed',
  // Resend refused to send because the address is on the suppression list (an earlier bounce or
  // complaint): for the sender the message is undeliverable.
  'email.suppressed': 'failed',
}

/**
 * Tags `sendMessage` puts on every email, so a delivery webhook can be attributed to the scope that sent
 * it. One Resend account (the operator's `RESEND_API_KEY`) and one webhook commonly serve every tenant of
 * an instance, so several channels hold the same signing secret and the signature alone cannot tell
 * them apart.
 */
export const RESEND_TENANT_TAG = 'om_tenant_id'
export const RESEND_ORGANIZATION_TAG = 'om_organization_id'

const RESEND_TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/

/** Resend tags identifying the sending scope; omitted for a send without a real tenant. */
export function buildResendScopeTags(scope: { tenantId: string; organizationId: string }): Array<{ name: string; value: string }> {
  if (!RESEND_TAG_VALUE.test(scope.tenantId) || scope.tenantId === 'system') return []
  const tags = [{ name: RESEND_TENANT_TAG, value: scope.tenantId }]
  if (RESEND_TAG_VALUE.test(scope.organizationId)) {
    tags.push({ name: RESEND_ORGANIZATION_TAG, value: scope.organizationId })
  }
  return tags
}

/**
 * A signed event tagged with another scope than the verifying channel's belongs to another channel that
 * shares the signing secret. Throwing makes the generic route try the next candidate instead of pinning
 * the event to the wrong tenant. A tenant-wide channel (its scope organization falls back to the tenant
 * id) accepts every organization of its tenant. Untagged events (sent before tagging) verify here; the
 * generic route records a delivery status only when no channel of another tenant or organization also
 * verifies it.
 */
function assertEventBelongsToScope(data: Record<string, unknown> | null, scope: VerifyWebhookInput['scope']): void {
  const tags = readRecord(data?.tags)
  if (!tags) return
  const tenantTag = readString(tags[RESEND_TENANT_TAG])
  if (tenantTag && tenantTag !== scope.tenantId) {
    throw new Error('[internal] Resend webhook event belongs to another tenant')
  }
  const organizationTag = readString(tags[RESEND_ORGANIZATION_TAG])
  const channelIsTenantWide = scope.organizationId === scope.tenantId
  if (organizationTag && !channelIsTenantWide && organizationTag !== scope.organizationId) {
    throw new Error('[internal] Resend webhook event belongs to another organization')
  }
}

function headerValue(headers: VerifyWebhookInput['headers'], ...names: string[]): string | null {
  for (const name of names) {
    const raw = headers[name] ?? headers[name.toLowerCase()]
    const value = Array.isArray(raw) ? raw[0] : raw
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function resolveReason(type: string, data: Record<string, unknown>): string | null {
  if (type === 'email.bounced') {
    const bounce = readRecord(data.bounce)
    if (!bounce) return null
    const kind = [readString(bounce.type), readString(bounce.subType)].filter(Boolean).join('/')
    const message = readString(bounce.message)
    return [kind, message].filter(Boolean).join(': ') || null
  }
  if (type === 'email.failed') return readString(readRecord(data.failed)?.reason)
  if (type === 'email.suppressed') {
    const suppressed = readRecord(data.suppressed)
    if (!suppressed) return 'suppressed'
    return ['suppressed', readString(suppressed.type), readString(suppressed.message)].filter(Boolean).join(': ')
  }
  return null
}

function resolveOccurredAt(event: Record<string, unknown>, data: Record<string, unknown>): string | null {
  const raw = readString(event.created_at) ?? readString(data.created_at)
  if (!raw) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/** Map a verified Resend event body to a delivery-status update; `null` for events that are not one. */
export function mapResendDeliveryEvent(event: Record<string, unknown>): ChannelDeliveryStatusUpdate | null {
  const type = readString(event.type)
  if (!type) return null
  const status = RESEND_DELIVERY_STATUS[type]
  if (!status) return null
  const data = readRecord(event.data)
  const externalMessageId = data ? readString(data.email_id) : null
  if (!data || !externalMessageId) return null
  return {
    externalMessageId,
    status,
    providerEventType: type,
    reason: resolveReason(type, data),
    occurredAt: resolveOccurredAt(event, data),
  }
}

export function verifyResendWebhook(input: VerifyWebhookInput): InboundMessage {
  const secret = readString(input.credentials.webhookSecret)
  if (!secret) {
    throw new Error('[internal] Resend webhook signing secret is not configured for this channel')
  }
  const id = headerValue(input.headers, 'svix-id', 'webhook-id')
  const timestamp = headerValue(input.headers, 'svix-timestamp', 'webhook-timestamp')
  const signature = headerValue(input.headers, 'svix-signature', 'webhook-signature')
  if (!id || !timestamp || !signature) {
    throw new Error('[internal] Resend webhook is missing its signature headers')
  }
  const body = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8')
  if (!verifyWebhookSignature(id, timestamp, body, signature, [secret]).valid) {
    throw new Error('[internal] Resend webhook signature verification failed')
  }

  let event: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(body)
    const record = readRecord(parsed)
    if (!record) throw new Error('not an object')
    event = record
  } catch {
    throw new Error('[internal] Resend webhook body is not a JSON object')
  }

  assertEventBelongsToScope(readRecord(event.data), input.scope)

  const deliveryStatus = mapResendDeliveryEvent(event)
  if (!deliveryStatus) {
    return { raw: event, eventType: 'other', metadata: { providerEventType: readString(event.type) } }
  }
  return { raw: event, eventType: 'status_update', deliveryStatus }
}
