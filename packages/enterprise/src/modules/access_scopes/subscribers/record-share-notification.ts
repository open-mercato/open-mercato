import type { EntityManager } from '@mikro-orm/core'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { RecordShareEventPayload } from '../services/recordShareStore'
import { notificationTypes, RECORD_SHARED_NOTIFICATION_TYPE } from '../notifications'

export const metadata = {
  event: 'access_scopes.record_share.created',
  persistent: true,
  id: 'access_scopes:record-share-notification',
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

async function isNotificationsModuleAvailable(ctx: ResolverContext): Promise<boolean> {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('notifications')
  const em = ctx.resolve<EntityManager>('em')
  const { Notification } = await import('@open-mercato/core/modules/notifications/data/entities')
  return Boolean(em.getMetadata().find(Notification))
}

export default async function handle(payload: RecordShareEventPayload, ctx: ResolverContext): Promise<void> {
  if (!payload?.tenantId || payload.granteeKind !== 'user' || !payload.granteeId) return
  const recipientUserId = payload.granteeId
  if (payload.sharedByUserId && payload.sharedByUserId === recipientUserId) return
  const typeDef = notificationTypes.find((entry) => entry.type === RECORD_SHARED_NOTIFICATION_TYPE)
  if (!typeDef) return
  if (!(await isNotificationsModuleAvailable(ctx))) return
  const notificationService = resolveNotificationService(ctx)
  const input = buildNotificationFromType(typeDef, {
    recipientUserId,
    bodyVariables: { access: payload.access },
    sourceEntityType: payload.entityId,
    sourceEntityId: payload.recordId,
    groupKey: `${RECORD_SHARED_NOTIFICATION_TYPE}:${payload.id}`,
  })
  await notificationService.create(input, { tenantId: payload.tenantId, organizationId: payload.organizationId ?? null })
}
