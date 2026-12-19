import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildBatchNotificationFromType,
  buildFeatureNotificationFromType,
} from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { creditReinstatementRefusedNotification } from '../notifications'
import { resolveAccountManagerUserId } from './creditIdentity'
import type { CommerceScope } from '../services/customerCreditService'

export async function notifyCreditReinstatementRefused(
  container: SoftResolver,
  em: EntityManager,
  scope: CommerceScope,
  orderId: string,
  customerId: string,
): Promise<void> {
  if (!isModuleEnabled('notifications')) return
  const notifications = tryResolve<NotificationService>(container, 'notificationService')
  if (!notifications) return

  const type = creditReinstatementRefusedNotification
  const options = {
    sourceEntityType: 'sales:sales_order',
    sourceEntityId: orderId,
    linkHref: `/backend/sales/orders/${orderId}`,
    groupKey: `${type.type}:${orderId}`,
  }
  const managerUserId = isModuleEnabled('customers')
    ? await resolveAccountManagerUserId(em, customerId, scope)
    : null

  if (managerUserId) {
    await notifications.createBatch(
      buildBatchNotificationFromType(type, { ...options, recipientUserIds: [managerUserId] }),
      scope,
      { skipExistingGroup: true },
    )
    return
  }

  await notifications.createForFeature({
    ...buildFeatureNotificationFromType(type, { ...options, requiredFeature: 'customer_groups.credit.manage' }),
    restrictRecipientsToOrganization: true,
  }, scope)
}
