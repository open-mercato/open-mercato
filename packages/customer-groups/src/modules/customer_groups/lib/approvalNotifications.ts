import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { approvalRequestedNotification } from '../notifications'
import { approvalAmountVariables } from './approvalEmails'

export const MERCHANT_APPROVAL_DECIDE_FEATURE = 'customer_groups.approvals.decide'

export type ApprovalNotificationScope = { tenantId: string; organizationId: string }

export type ApprovalRequestedNotificationInput = {
  approvalId: string
  customerId: string
  amountGross: MoneySnapshot
}

export async function notifyMerchantDecidersOfApprovalRequested(
  container: SoftResolver,
  scope: ApprovalNotificationScope,
  input: ApprovalRequestedNotificationInput,
): Promise<void> {
  if (!isModuleEnabled('notifications')) return
  const notifications = tryResolve<NotificationService>(container, 'notificationService')
  if (!notifications) return

  const type = approvalRequestedNotification
  try {
    await notifications.createForFeature({
      ...buildFeatureNotificationFromType(type, {
        requiredFeature: MERCHANT_APPROVAL_DECIDE_FEATURE,
        bodyVariables: approvalAmountVariables(input.amountGross),
        sourceEntityType: 'customer_groups:customer_purchase_approval',
        sourceEntityId: input.approvalId,
        linkHref: isModuleEnabled('customers') ? `/backend/customers/companies-v2/${input.customerId}` : undefined,
        groupKey: `${type.type}:${input.approvalId}`,
      }),
      restrictRecipientsToOrganization: true,
    }, scope)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'customer_groups',
      code: 'customer_groups.approval_notification_failed',
      attributes: {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        approvalId: input.approvalId,
        kind: 'requested',
      },
    })
    throw error
  }
}
