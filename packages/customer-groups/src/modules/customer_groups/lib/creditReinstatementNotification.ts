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
import { notifyAccountManagerOrCreditManagers } from './creditNotifications'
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

  await notifyAccountManagerOrCreditManagers(notifications, scope, {
    managerUserId,
    toManager: (recipientUserId) =>
      buildBatchNotificationFromType(type, { ...options, recipientUserIds: [recipientUserId] }),
    managerOptions: { skipExistingGroup: true },
    toCreditManagers: () => ({
      ...buildFeatureNotificationFromType(type, { ...options, requiredFeature: 'customer_groups.credit.manage' }),
      restrictRecipientsToOrganization: true,
    }),
  })
}
