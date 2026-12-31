import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { notificationTypes } from '../notifications'

const logger = createLogger('checkout').child({ component: 'ops-notification' })

export const CHECKOUT_ATTENTION_NOTIFICATION_TYPE = 'checkout.session.attentionRequired'
export const CHECKOUT_ATTENTION_REQUIRED_FEATURE = 'checkout.sessions.view'

type ResolvingContainer = SoftResolver & { resolve: (name: string) => unknown }

export type CheckoutAttentionInput = {
  tenantId: string
  organizationId: string
  sessionId: string
  attempt: number
  failureCode: string
  salesOrderId?: string | null
  orderNumber?: string | null
}

/** The order link only points at a page that exists: `sales` is an optional peer of checkout. */
function salesPagesAvailable(): boolean {
  return !hasEnabledModulesRegistry() || isModuleEnabled('sales')
}

/**
 * §10.1: the staff notice of a submit that needs a person. Only ids, the failure code, the order
 * number and the attempt reach the body, never buyer data. One notice per
 * (session, attempt, failure code): a repeat refreshes it. A failed notify is reported and never
 * fails the caller.
 */
export async function notifyCheckoutAttentionRequired(
  container: ResolvingContainer,
  input: CheckoutAttentionInput,
): Promise<void> {
  try {
    const typeDef = notificationTypes.find((entry) => entry.type === CHECKOUT_ATTENTION_NOTIFICATION_TYPE)
    if (!typeDef) return
    const notificationService = resolveNotificationService(container as Parameters<typeof resolveNotificationService>[0])
    const notification = buildFeatureNotificationFromType(typeDef, {
      requiredFeature: CHECKOUT_ATTENTION_REQUIRED_FEATURE,
      bodyVariables: {
        sessionId: input.sessionId,
        attempt: String(input.attempt),
        failureCode: input.failureCode,
        orderNumber: input.orderNumber ?? input.salesOrderId ?? '—',
      },
      sourceEntityType: 'checkout:checkout_session',
      sourceEntityId: input.sessionId,
      linkHref: input.salesOrderId && salesPagesAvailable() ? `/backend/sales/orders/${input.salesOrderId}` : undefined,
      groupKey: `${input.sessionId}:${input.attempt}:${input.failureCode}`,
    })
    await notificationService.createForFeature(notification, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
  } catch (error) {
    logger.error('checkout attention notification failed', { sessionId: input.sessionId, failureCode: input.failureCode, err: error })
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.attention_notification_failed',
      attributes: { sessionId: input.sessionId, attempt: input.attempt, failureCode: input.failureCode },
    })
  }
}
