import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
<<<<<<< HEAD
=======
import { isNotificationsModuleAvailable } from '../lib/notificationsAvailability'
import type { RecordLockService } from '../lib/recordLockService'
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
import {
  resolveRecordLockNotificationType,
  resolveRecordResourceLink,
} from '../lib/notificationHelpers'

export const metadata = {
  event: 'record_locks.incoming_changes.available',
  persistent: true,
  id: 'record_locks:incoming-changes-notification',
}

type Payload = {
  resourceKind: string
  resourceId: string
  tenantId: string
  organizationId?: string | null
  recipientUserIds?: string[]
  incomingActorUserId?: string | null
  incomingActionLogId?: string | null
  changedFields?: string | null
  changedRowsJson?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: Payload, ctx: ResolverContext) {
  const recipientUserIds = Array.isArray(payload.recipientUserIds)
    ? Array.from(new Set(payload.recipientUserIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
    : []
  if (!recipientUserIds.length) return

<<<<<<< HEAD
=======
  if (!(await isNotificationsModuleAvailable(ctx))) return
  const recordLockService = ctx.resolve<RecordLockService>('recordLockService')
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
  const notificationService = resolveNotificationService(ctx)
  const typeDef = resolveRecordLockNotificationType('record_locks.incoming_changes.available')
  if (!typeDef) return

  const linkHref = resolveRecordResourceLink(payload.resourceKind, payload.resourceId)
  const changedFields = typeof payload.changedFields === 'string' && payload.changedFields.trim().length > 0
    ? payload.changedFields
    : '-'

  const authorizedRecipientIds = await recordLockService.filterTargetReaders({
    resourceKind: payload.resourceKind,
    resourceId: payload.resourceId,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
  }, recipientUserIds)

  const recipientChanges = await recordLockService.projectTargetNotificationChanges({
    resourceKind: payload.resourceKind, resourceId: payload.resourceId,
    tenantId: payload.tenantId, organizationId: payload.organizationId ?? null,
  }, authorizedRecipientIds, {
    changedFields,
    changedRowsJson: typeof payload.changedRowsJson === 'string' ? payload.changedRowsJson : '',
  })

  for (const recipientUserId of authorizedRecipientIds) {
    const changes = recipientChanges.get(recipientUserId) ?? { changedFields: '-', changedRowsJson: '' }
    const notificationInput = buildNotificationFromType(typeDef, {
      recipientUserId,
      bodyVariables: {
        resourceKind: payload.resourceKind,
        changedFields: changes.changedFields,
        changedRowsJson: changes.changedRowsJson,
      },
      sourceEntityType: 'record_locks:incoming_change',
      sourceEntityId: payload.incomingActionLogId ?? undefined,
      linkHref,
      groupKey: payload.incomingActionLogId
        ? `record_locks.incoming_changes:${payload.incomingActionLogId}`
        : `record_locks.incoming_changes:${payload.resourceKind}:${payload.resourceId}`,
    })

    await notificationService.create(notificationInput, {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    })
  }
}
