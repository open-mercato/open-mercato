import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { notificationTypes } from '../notifications'

export const USAGE_REINSTATE_BLOCKED_NOTIFICATION_TYPE = 'promotions.usage.reinstate_blocked'
export const USAGE_REINSTATE_BLOCKED_REQUIRED_FEATURE = 'promotions.usage.manage'

const BODY_NOT_CANCELLED_KEY = 'promotions.notifications.usageReinstateBlocked.bodyNotCancelled'

export type UsageReinstateBlockedOutcome = 'cancelled' | 'not_cancelled'

export type UsageReinstateBlockedNotificationInput = {
  tenantId: string
  organizationId: string
  orderId: string
  outcome: UsageReinstateBlockedOutcome
}

type ResolverContainer = {
  resolve: (name: string) => unknown
}

/**
 * Tells holders of `promotions.usage.manage` in the order's organization that a revived order's
 * usage could not be reinstated, with the body matching the refusal outcome: `cancelled` when the
 * system re-cancel committed, `not_cancelled` when the order stays live with an unbacked discount.
 * Both outcomes share one group per order. The notifications service refreshes a recipient's
 * unread, read or actioned notification of the same type and group in place, so a later outcome
 * (a retry that cancels after a transient failure) replaces the earlier one; a dismissed one is not
 * reopened.
 */
export async function createUsageReinstateBlockedNotification(
  container: ResolverContainer,
  input: UsageReinstateBlockedNotificationInput,
): Promise<void> {
  if (!isModuleEnabled('notifications')) return
  const typeDef = notificationTypes.find((definition) => definition.type === USAGE_REINSTATE_BLOCKED_NOTIFICATION_TYPE)
  if (!typeDef) throw new Error(`[internal] notification type ${USAGE_REINSTATE_BLOCKED_NOTIFICATION_TYPE} is not declared`)
  const notification = buildFeatureNotificationFromType(typeDef, {
    requiredFeature: USAGE_REINSTATE_BLOCKED_REQUIRED_FEATURE,
    bodyVariables: { orderId: input.orderId },
    sourceEntityType: 'sales:sales_order',
    sourceEntityId: input.orderId,
    ...(isModuleEnabled('sales') ? { linkHref: `/backend/sales/orders/${input.orderId}` } : {}),
    groupKey: `${USAGE_REINSTATE_BLOCKED_NOTIFICATION_TYPE}:${input.orderId}`,
  })
  const body = input.outcome === 'not_cancelled' ? { bodyKey: BODY_NOT_CANCELLED_KEY, body: BODY_NOT_CANCELLED_KEY } : {}
  await resolveNotificationService(container).createForFeature(
    { ...notification, ...body, restrictRecipientsToOrganization: true },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}
