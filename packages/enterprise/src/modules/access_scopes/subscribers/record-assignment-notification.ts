import type { EntityManager } from '@mikro-orm/core'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { RecordAssignmentEventPayload } from '../commands/recordAssignments'
import { notificationTypes, RECORD_ASSIGNED_NOTIFICATION_TYPE } from '../notifications'

export const metadata = {
  event: 'access_scopes.record_assignment.created',
  persistent: true,
  id: 'access_scopes:record-assignment-notification',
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

/**
 * The notification is tenant-wide: the recipient may belong to another company than the record, and the service
 * only finds recipients of the company it is given. A recipient who no longer exists or is deactivated is skipped.
 */
export default async function handle(payload: RecordAssignmentEventPayload, ctx: ResolverContext): Promise<void> {
  const recipientUserId = payload?.userId
  if (!recipientUserId || !payload.tenantId) return
  if (payload.assignedByUserId && payload.assignedByUserId === recipientUserId) return
  const typeDef = notificationTypes.find((entry) => entry.type === RECORD_ASSIGNED_NOTIFICATION_TYPE)
  if (!typeDef) return
  if (!(await isNotificationsModuleAvailable(ctx))) return
  const notificationService = resolveNotificationService(ctx)
  const input = buildNotificationFromType(typeDef, {
    recipientUserId,
    bodyVariables: { relation: payload.relation },
    sourceEntityType: payload.entityId,
    sourceEntityId: payload.recordId,
    groupKey: `${RECORD_ASSIGNED_NOTIFICATION_TYPE}:${payload.id}`,
  })
  try {
    await notificationService.create(input, { tenantId: payload.tenantId, organizationId: null })
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 404) return
    throw error
  }
}
