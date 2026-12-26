import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { notifySupportTicket } from '../lib/support/notifications'

const logger = createLogger('staff').child({ component: 'subscribers/support-ticket-customer-replied-notification' })

export const metadata = {
  event: 'staff.support_ticket.customer_replied',
  persistent: true,
  id: 'staff:support-ticket-customer-replied-notification',
}

type ResolverContext = { resolve: <T = unknown>(name: string) => T }

type Payload = Record<string, unknown>

export default async function handle(payload: Payload, ctx: ResolverContext): Promise<void> {
  try {
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : null
    const tenantId = typeof payload.tenantId === 'string' ? payload.tenantId : null
    const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null
    if (!taskId || !tenantId || !organizationId) return
    await notifySupportTicket(ctx, { taskId, tenantId, organizationId, kind: 'customer_replied' })
  } catch (err) {
    logger.error('staff:support-ticket-customer-replied-notification failed', { err, id: payload?.id ?? null })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.support_ticket_customer_replied_notification_failed' })
    throw err
  }
}
