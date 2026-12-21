/**
 * Re-emits every canonical interaction change as the payload-minimal
 * `customers.calendar.changed` browser signal so open calendar views refetch.
 *
 * The interaction events themselves are not browser-broadcast: their payloads
 * name the parent person/company and the interaction type, and the SSE bridge
 * fans out to the whole organization audience. The signal carries only the
 * tenant and organization scope. Email rows never appear on the calendar and
 * are skipped. Ephemeral so the signal follows the write without a queue hop;
 * `broadcastCoalescing` on the event bounds bursts (bulk sync, undo).
 */
import { emitCustomersEvent } from '../events'

type InteractionEventPayload = {
  tenantId?: string | null
  organizationId?: string | null
  interactionType?: string | null
}

export const metadata = {
  event: 'customers.interaction.*',
  persistent: false,
  id: 'customers:calendar-changed-broadcast',
}

export default async function handler(payload: InteractionEventPayload): Promise<void> {
  const tenantId = typeof payload?.tenantId === 'string' && payload.tenantId ? payload.tenantId : null
  if (!tenantId) return
  if (payload?.interactionType === 'email') return
  const organizationId = typeof payload?.organizationId === 'string' && payload.organizationId ? payload.organizationId : null
  await emitCustomersEvent('customers.calendar.changed', { tenantId, organizationId })
}
