import type { EntityManager } from '@mikro-orm/core'
import { Notification } from '../data/entities'
import type { CreateNotificationInput } from '../data/validators'
import { NOTIFICATION_EVENTS } from './events'
import { assertSafeNotificationHref, sanitizeNotificationActions } from './safeHref'

export type NotificationContentInput = Omit<CreateNotificationInput, 'recipientUserId'>

export type NotificationTenantContext = {
  tenantId: string
  organizationId?: string | null
}

export function buildNotificationEntity(
  em: EntityManager,
  input: NotificationContentInput,
  recipientUserId: string,
  ctx: NotificationTenantContext,
  channels: string[] | null = null
): Notification {
  const actions = sanitizeNotificationActions(input.actions)
  const linkHref = assertSafeNotificationHref(input.linkHref)

  return em.create(Notification, {
    recipientUserId,
    type: input.type,
    // i18n-first: store keys and variables for translation at display time
    titleKey: input.titleKey,
    bodyKey: input.bodyKey,
    titleVariables: input.titleVariables,
    bodyVariables: input.bodyVariables,
    // Fallback text (required for backward compatibility)
    title: input.title || input.titleKey || '',
    body: input.body,
    icon: input.icon,
    severity: input.severity ?? 'info',
    actionData: actions
      ? {
          actions,
          primaryActionId: input.primaryActionId,
        }
      : null,
    sourceModule: input.sourceModule,
    sourceEntityType: input.sourceEntityType,
    sourceEntityId: input.sourceEntityId,
    linkHref,
    groupKey: input.groupKey,
    data: input.data ?? null,
    pushOptions: input.pushOptions ?? null,
    channels,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
  })
}

type NotificationEventBus = {
  emit: (
    event: string,
    payload: unknown,
    options?: ReturnType<typeof organizationEventScope> & { persistent?: boolean },
  ) => Promise<void>
}

export async function emitNotificationCreated(
<<<<<<< HEAD
  eventBus: { emit: (event: string, payload: unknown) => Promise<void> },
=======
  eventBus: NotificationEventBus,
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
  notification: Notification,
  ctx: NotificationTenantContext
): Promise<void> {
  await eventBus.emit(NOTIFICATION_EVENTS.CREATED, {
    notificationId: notification.id,
    recipientUserId: notification.recipientUserId,
    type: notification.type,
    title: notification.title,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
<<<<<<< HEAD
  })
}

export async function emitNotificationCreatedBatch(
  eventBus: { emit: (event: string, payload: unknown) => Promise<void> },
=======
    ...(refreshed ? { refreshed: true } : {}),
  } satisfies NotificationCreatedPayload, { ...organizationEventScope(notification), persistent: true })
}

export async function emitNotificationCreatedBatch(
  eventBus: NotificationEventBus,
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
  notifications: Notification[],
  ctx: NotificationTenantContext
): Promise<void> {
  for (const notification of notifications) {
    await emitNotificationCreated(eventBus, notification, ctx)
  }
}
