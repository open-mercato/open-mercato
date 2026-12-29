import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CalendarConnection } from '../data/entities'
import type { ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'subscriber:notification-privacy-kept' })

export const metadata = {
  event: 'calendar_sync.event_link.privacy_changed_kept',
  persistent: true,
  id: 'calendar_sync:notification-privacy-kept',
}

type PrivacyKeptPayload = {
  tenantId?: string
  organizationId?: string | null
  connectionId?: string
  linkId?: string
  interactionId?: string
}

type NotificationServiceLike = {
  create(input: Record<string, unknown>, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
}

export default async function handle(
  payload: PrivacyKeptPayload,
  ctx: ResolverLike,
): Promise<void> {
  if (!payload?.tenantId || !payload?.connectionId) return

  const notificationService = ctx.resolve<NotificationServiceLike>('notificationService', {
    allowUnregistered: true,
  })
  if (!notificationService?.create) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = await em.findOne(CalendarConnection, {
    id: payload.connectionId,
    tenantId: payload.tenantId,
    deletedAt: null,
  })
  if (!conn) return

  try {
    await notificationService.create(
      {
        recipientUserId: conn.userId,
        type: 'calendar_sync.privacy_changed_kept',
        titleKey: 'calendar_sync.notifications.privacyChangedKept.title',
        bodyKey: 'calendar_sync.notifications.privacyChangedKept.body',
        severity: 'warning',
        linkHref: '/backend/profile/calendar-sync',
        sourceModule: 'calendar_sync',
        sourceEntityType: 'calendar_sync.event_link',
        sourceEntityId: payload.linkId ?? conn.id,
        metadata: {
          interactionId: payload.interactionId ?? null,
          linkId: payload.linkId ?? null,
        },
      },
      { tenantId: conn.tenantId, organizationId: conn.organizationId ?? null },
    )
  } catch {
    const attributes = { connectionId: conn.id }
    const message = 'Failed to create privacy_changed_kept notification'
    logger.warn(message, attributes)
    reportTelemetryError(new Error(`[internal] ${message}`), {
      module: 'calendar_sync',
      code: 'calendar_sync.privacy_notification_failed',
      attributes,
    })
  }
}
