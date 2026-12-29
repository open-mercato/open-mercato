import type { EntityManager } from '@mikro-orm/postgresql'
import { moneySnapshotSchema, restoreMoney } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import type { ApprovalEmailFacts } from './approvalEmails'

export type ApprovalSubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

const scopeSchema = z.object({ tenantId: z.uuid(), organizationId: z.uuid() })

const approvalEventSchema = z.object({
  tenantId: z.uuid(),
  organizationId: z.uuid(),
  approvalId: z.uuid(),
  customerId: z.uuid(),
  amountGross: moneySnapshotSchema,
  approvalPolicy: z.enum(['buyer', 'merchant', 'both']),
  requestedBy: z.object({ actorType: z.enum(['customer_user', 'staff_user']), actorId: z.string().min(1) }),
})

export function parseApprovalSubscriberEvent(payload: unknown, ctx: ApprovalSubscriberContext): ApprovalEmailFacts | null {
  const scopeResult = scopeSchema.safeParse(ctx)
  const payloadResult = approvalEventSchema.safeParse(payload)
  if (!scopeResult.success || !payloadResult.success) return null
  const event = payloadResult.data
  const scope = scopeResult.data
  if (event.tenantId !== scope.tenantId || event.organizationId !== scope.organizationId) {
    reportTelemetryError(new Error('[internal] approval event scope differs from the subscriber scope'), {
      module: 'customer_groups',
      code: 'customer_groups.approval_event_scope_mismatch',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId, approvalId: event.approvalId },
    })
    return null
  }
  try {
    restoreMoney(event.amountGross)
  } catch {
    return null
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    approvalId: event.approvalId,
    customerId: event.customerId,
    amountGross: event.amountGross,
    approvalPolicy: event.approvalPolicy,
    requestedBy: event.requestedBy,
  }
}

export function forkSubscriberEm(ctx: ApprovalSubscriberContext): EntityManager {
  return ctx.resolve<EntityManager>('em').fork()
}
