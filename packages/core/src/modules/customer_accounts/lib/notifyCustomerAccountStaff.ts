import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events/types'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { resolveNotificationActionHref } from '@open-mercato/core/modules/notifications/lib/safeHref'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerUser } from '../data/entities'
import { notificationTypes } from '../notifications'
import { DOMAIN_OWNERSHIP_UNVERIFIED } from './domainMappingLifecycle'
import { arePortalNotificationsAvailable } from './portalNotificationsAvailability'

const logger = createLogger('customer_accounts').child({ component: 'staff-notifications' })

type StaffNotificationType =
  | 'customer_accounts.user.signup'
  | 'customer_accounts.domain_mapping.verified'
  | 'customer_accounts.domain_mapping.activated'
  | 'customer_accounts.domain_mapping.dns_failed'
  | 'customer_accounts.domain_mapping.tls_failed'

export async function notifyCustomerAccountStaff(
  payload: unknown,
  ctx: SubscriberContext,
  type: StaffNotificationType,
): Promise<void> {
  if (!payload || typeof payload !== 'object') return
  const { id, tenantId, organizationId, email, reason, emailVerified } = payload as Record<string, unknown>
  if (typeof id !== 'string' || !id || typeof tenantId !== 'string' || !tenantId ||
      typeof organizationId !== 'string' || !organizationId) return
  if (ctx.tenantId !== tenantId || ctx.organizationId !== organizationId) return

  const isSignup = type === 'customer_accounts.user.signup'
  if (isSignup && (typeof email !== 'string' || !email)) return
  // Public self-signups emit customer_accounts.user.created before email verification.
  // Skip notifying staff until the email address is verified to prevent unauthenticated
  // notification/email fan-out amplification.
  if (isSignup && emailVerified === false) return

  try {
    const em = ctx.resolve<EntityManager>('em')
    if (!arePortalNotificationsAvailable(em)) return

    if (isSignup && em.getMetadata?.().find(CustomerUser)) {
      const existingUser = await em.findOne(
        CustomerUser,
        { id, tenantId, organizationId, deletedAt: null },
        { fields: ['id', 'isActive', 'emailVerifiedAt'] },
      )
      if (existingUser && (!existingUser.isActive || !existingUser.emailVerifiedAt)) return
    }

    const typeDefinition = notificationTypes.find((definition) => definition.type === type)
    if (!typeDefinition) throw new Error(`[internal] Customer account notification type is missing: ${type}`)

    const input = buildFeatureNotificationFromType(typeDefinition, {
      requiredFeature: isSignup ? 'customer_accounts.manage' : 'customer_accounts.domain.manage',
      sourceEntityType: isSignup ? 'customer_accounts:customer_user' : 'customer_accounts:domain_mapping',
      sourceEntityId: id,
      groupKey: id,
      linkHref: resolveNotificationActionHref(typeDefinition.linkHref, encodeURIComponent(id)),
      bodyVariables: type === 'customer_accounts.domain_mapping.dns_failed'
        ? { reason: typeof reason === 'string' && reason !== DOMAIN_OWNERSHIP_UNVERIFIED ? reason : '' }
        : undefined,
    })
    const notificationService = resolveNotificationService(ctx.container ?? ctx)
    await notificationService.createForFeature(
      { ...input, restrictRecipientsToOrganization: true },
      { tenantId, organizationId },
    )
  } catch (error) {
    const attributes = { type, tenantId, organizationId, sourceEntityId: id }
    logger.error('Failed to create customer account staff notification', { ...attributes, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.staff_notification_failed',
      attributes,
    })
    throw error
  }
}
