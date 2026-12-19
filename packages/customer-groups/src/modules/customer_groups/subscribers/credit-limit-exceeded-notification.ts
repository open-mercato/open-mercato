import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { moneySnapshotSchema } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { createCreditLimitExceededNotification } from '../lib/creditNotifications'

const logger = createLogger('customer_groups').child({ component: 'credit-limit-exceeded-notification' })

export const metadata = {
  event: 'customer_groups.credit.limit_exceeded',
  persistent: true,
  id: 'customer_groups:credit-limit-exceeded-notification',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

const scopeSchema = z.object({ tenantId: z.uuid(), organizationId: z.uuid() })

const payloadSchema = z.object({
  tenantId: z.uuid(),
  organizationId: z.uuid(),
  creditAccountId: z.uuid(),
  customerId: z.uuid(),
  currencyCode: z.string().min(1),
  requestedAmount: moneySnapshotSchema,
  exposure: moneySnapshotSchema,
  creditLimit: moneySnapshotSchema,
  sourceType: z.enum(['checkout', 'order']),
  sourceId: z.uuid(),
})

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const scopeResult = scopeSchema.safeParse({ tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  const payloadResult = payloadSchema.safeParse(payload)
  if (!scopeResult.success || !payloadResult.success) {
    logger.warn('Skipped a credit.limit_exceeded event without a valid scope or payload', {
      scopeValid: scopeResult.success,
      payloadValid: payloadResult.success,
    })
    reportTelemetryError(new Error('[internal] credit.limit_exceeded event without a valid scope or payload'), {
      module: 'customer_groups',
      code: 'customer_groups.credit_limit_event_invalid',
    })
    return
  }
  const scope = scopeResult.data
  const event = payloadResult.data
  if (event.tenantId !== scope.tenantId || event.organizationId !== scope.organizationId) {
    reportTelemetryError(new Error('[internal] credit event scope differs from the subscriber scope'), {
      module: 'customer_groups',
      code: 'customer_groups.credit_event_scope_mismatch',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId, creditAccountId: event.creditAccountId },
    })
    return
  }

  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    await createCreditLimitExceededNotification(ctx, em, scope, {
      reason: 'refused',
      creditAccountId: event.creditAccountId,
      customerId: event.customerId,
      currencyCode: event.creditLimit.currencyCode,
      requestedAmount: event.requestedAmount.amount,
      exposure: event.exposure.amount,
      creditLimit: event.creditLimit.amount,
      sourceType: event.sourceType,
      sourceId: event.sourceId,
    })
  } catch (error) {
    const attributes = { tenantId: scope.tenantId, organizationId: scope.organizationId, creditAccountId: event.creditAccountId }
    logger.error('Failed to notify a refused credit reservation', { ...attributes, err: error })
    reportTelemetryError(error, { module: 'customer_groups', code: 'customer_groups.credit_limit_notification_failed', attributes })
    throw error
  }
}
