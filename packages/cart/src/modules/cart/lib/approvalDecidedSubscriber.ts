import type { EntityManager } from '@mikro-orm/postgresql'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { clearAwaitingApproval } from './approvalLifecycle'

export type CartApprovalSubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

const approvalDecidedPayloadSchema = z.object({
  approvalId: z.uuid(),
  subjectType: z.string(),
  subjectId: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
})

export const CART_APPROVAL_SUBSCRIBER_FAILED = 'cart.approval_subscriber_failed'

/**
 * §9a.5: on a `customer_groups.approval.*` decision for a cart, clears `awaiting_approval_since`
 * while `approval_id` still names that approval. Another subject, a malformed payload or a
 * payload outside the subscriber's scope is terminal. A failed write is reported and rethrown,
 * so the persistent queue redelivers.
 */
export function createCartApprovalDecidedHandler(subscriberId: string) {
  return async function handleCartApprovalDecided(payload: unknown, ctx: CartApprovalSubscriberContext): Promise<void> {
    const parsed = approvalDecidedPayloadSchema.safeParse(payload)
    if (!parsed.success) return
    const event = parsed.data
    if (event.subjectType !== 'cart') return
    if (ctx.tenantId && ctx.tenantId !== event.tenantId) return
    if (ctx.organizationId && ctx.organizationId !== event.organizationId) return
    try {
      const em = ctx.resolve<EntityManager>('em').fork()
      await clearAwaitingApproval(
        em,
        { id: event.subjectId, tenantId: event.tenantId, organizationId: event.organizationId },
        event.approvalId,
      )
    } catch (error) {
      reportTelemetryError(error, {
        module: 'cart',
        code: CART_APPROVAL_SUBSCRIBER_FAILED,
        attributes: { subscriberId, approvalId: event.approvalId },
      })
      throw error
    }
  }
}
