import type { EntityManager } from '@mikro-orm/postgresql'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CheckoutSessionPendingEvent } from '../data/entities'
import { emitCheckoutEvent } from '../events'

type CheckoutEventId = Parameters<typeof emitCheckoutEvent>[0]

type ResolvingContainer = SoftResolver & { resolve: (name: string) => unknown }

export type PendingEventsScope = { tenantId: string; organizationId: string }

const MAX_DELIVERIES_PER_CALL = 16

function readHead(rows: unknown): CheckoutSessionPendingEvent | null {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const head = (rows[0] as { head?: unknown }).head
  if (!head || typeof head !== 'object') return null
  const entry = head as { eventId?: unknown; payload?: unknown }
  if (typeof entry.eventId !== 'string' || entry.eventId.length === 0) return null
  const payload = entry.payload && typeof entry.payload === 'object' ? (entry.payload as Record<string, unknown>) : {}
  return { eventId: entry.eventId, payload }
}

/**
 * §10 "Terminal events (durable delivery)": emits the head of `pending_events` as a persistent,
 * enqueue-only event and removes it only after the emit resolved, with one conditional update on
 * the head entry. A rejected emit stops the delivery and leaves the entry for the sweep.
 * Returns the number of entries delivered.
 */
export async function deliverPendingSessionEvents(
  container: ResolvingContainer,
  scope: PendingEventsScope,
  sessionId: string,
): Promise<number> {
  const em = (container.resolve('em') as EntityManager).fork()
  const enqueueOnly = {
    persistent: true,
    deliverInline: false,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
  let delivered = 0
  while (delivered < MAX_DELIVERIES_PER_CALL) {
    const head = readHead(
      await em.execute(
        `SELECT pending_events->0 AS head
           FROM checkout_sessions
          WHERE id = ? AND tenant_id = ? AND organization_id = ?
            AND pending_events IS NOT NULL AND jsonb_array_length(pending_events) > 0`,
        [sessionId, scope.tenantId, scope.organizationId],
      ),
    )
    if (!head) return delivered
    try {
      await emitCheckoutEvent(head.eventId as CheckoutEventId, head.payload, enqueueOnly)
    } catch (error) {
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.pending_event_emit_failed',
        attributes: { sessionId, eventId: head.eventId },
      })
      return delivered
    }
    await em.execute(
      `UPDATE checkout_sessions
          SET pending_events = CASE WHEN jsonb_array_length(pending_events) > 1 THEN pending_events - 0 ELSE NULL END
        WHERE id = ? AND tenant_id = ? AND organization_id = ?
          AND pending_events->0->>'eventId' = ?
          AND pending_events->0 = ?::jsonb`,
      [sessionId, scope.tenantId, scope.organizationId, head.eventId, JSON.stringify(head)],
    )
    delivered += 1
  }
  return delivered
}
