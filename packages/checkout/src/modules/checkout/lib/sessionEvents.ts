import type { EntityManager } from '@mikro-orm/postgresql'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutSessionEvent } from '../data/entities'
import { emitCheckoutEvent } from '../events'

const PII_KEY_PATTERN = /email|phone|address|firstname|lastname|name|card|cvv|secret|token|password|ip\b|user_agent|useragent/i

function redactValue(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) {
    return value
      .map((entry) => redactValue(entry))
      .filter((entry) => entry !== undefined)
  }
  if (typeof value === 'object') return redactSessionEventPayload(value as Record<string, unknown>)
  return undefined
}

/**
 * §4.2/§13: session event payloads hold ids, codes, amounts and statuses only. Keys whose name
 * looks like personal data are dropped recursively and only plain values survive, so a caller
 * cannot persist an address, e-mail, phone, card data or a secret by forgetting to redact.
 */
export function redactSessionEventPayload(
  input: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!input) return null
  const result: Record<string, unknown> = {}
  for (const [key, rawValue] of Object.entries(input)) {
    if (PII_KEY_PATTERN.test(key)) continue
    const value = redactValue(rawValue)
    if (value === undefined) continue
    result[key] = value
  }
  return result
}

export type SessionEventKind =
  | 'step_entered'
  | 'field_updated'
  | 'rate_quoted'
  | 'promotions_evaluated'
  | 'cart_locked'
  | 'stock_reserved'
  | 'credit_reserved'
  | 'document_created'
  | 'stock_committed'
  | 'promotions_registered'
  | 'payment_initiated'
  | 'payment_result'
  | 'approval_state'
  | 'recovery'
  | 'compensation'
  | 'failure'
  | 'session_created'
  | 'session_canceled'
  | 'session_expired'

export type SessionEventActor = 'buyer' | 'system' | 'merchant' | 'agent'

/**
 * §4.2: the submit-path kinds carry ids, codes, statuses, the step, the attempt and the action
 * names only. A key outside its kind's list is dropped before the row is written, after the
 * name-based redaction above; the other kinds keep that redaction alone.
 */
export const SESSION_EVENT_PAYLOAD_KEYS: Partial<Record<SessionEventKind, readonly string[]>> = {
  cart_locked: ['attempt', 'cartId', 'purpose'],
  stock_reserved: ['attempt', 'reservationId', 'status', 'skipped'],
  document_created: ['attempt', 'salesOrderId', 'duplicate', 'reused'],
  stock_committed: ['attempt', 'reservationId', 'status', 'skipped'],
  promotions_registered: ['attempt', 'salesOrderId', 'promotionIds', 'codeIds'],
  compensation: ['attempt', 'atStep', 'actions', 'failureCode', 'salesOrderId', 'status', 'submitProgress'],
  failure: ['attempt', 'atStep', 'action', 'actions', 'failureCode', 'code', 'retryCount', 'salesOrderId', 'status'],
  recovery: ['attempt', 'holderSessionId', 'holderAttempt', 'reason', 'status', 'submitProgress'],
}

export function restrictSessionEventPayload(
  kind: SessionEventKind,
  payload: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const allowed = SESSION_EVENT_PAYLOAD_KEYS[kind]
  if (!allowed || !payload) return payload
  const result: Record<string, unknown> = {}
  for (const key of allowed) {
    if (payload[key] !== undefined) result[key] = payload[key]
  }
  return result
}

/** Appends one row to the append-only session audit trail; the payload is redacted here. */
export async function writeSessionEvent(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    sessionId: string
    kind: SessionEventKind
    actor: SessionEventActor
    payload?: Record<string, unknown> | null
  },
): Promise<void> {
  const event = em.create(CheckoutSessionEvent, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    kind: input.kind,
    actor: input.actor,
    payload: restrictSessionEventPayload(input.kind, redactSessionEventPayload(input.payload ?? null)),
  })
  em.persist(event)
  await em.flush()
}

export type PendingCheckoutEvent = {
  eventId:
    | 'checkout.session.created'
    | 'checkout.session.cancelled'
    | 'checkout.session.stepChanged'
    | 'checkout.session.expired'
  payload: Record<string, unknown> & { sessionId: string }
}

/** Emits events collected inside a transaction once it committed; a failed emit is reported, never thrown. */
export async function emitAfterCommit(events: PendingCheckoutEvent[]): Promise<void> {
  for (const event of events) {
    try {
      await emitCheckoutEvent(event.eventId, event.payload)
    } catch (error) {
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.session_event_emit_failed',
        attributes: { eventId: event.eventId, sessionId: event.payload.sessionId },
      })
    }
  }
}
