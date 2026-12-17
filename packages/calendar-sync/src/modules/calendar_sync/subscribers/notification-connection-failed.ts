import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CalendarConnection } from '../data/entities'
import type { ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'subscriber:notification-connection-failed' })

export const metadata = {
  event: 'calendar_sync.connection.failed',
  persistent: true,
  id: 'calendar_sync:notification-connection-failed',
}

type ConnectionFailedPayload = {
  tenantId?: string
  organizationId?: string | null
  connectionId?: string
  reason?: string
  count?: number
}

type NotificationServiceLike = {
  create(input: Record<string, unknown>, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
}

export default async function handle(
  payload: ConnectionFailedPayload,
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
        type: 'calendar_sync.connection_failed',
        titleKey: 'calendar_sync.notifications.connectionFailed.title',
        bodyKey: 'calendar_sync.notifications.connectionFailed.body',
        severity: 'warning',
        linkHref: '/backend/profile/calendar-sync',
        sourceModule: 'calendar_sync',
        sourceEntityType: 'calendar_sync.connection',
        sourceEntityId: conn.id,
        metadata: {
          reason: payload.reason ?? null,
          count: payload.count ?? null,
          providerKey: conn.providerKey,
        },
      },
      { tenantId: conn.tenantId, organizationId: conn.organizationId ?? null },
    )
  } catch {
    const attributes = { connectionId: conn.id }
    const message = 'Failed to create connection_failed notification'
    logger.warn(message, attributes)
    reportTelemetryError(new Error(`[internal] ${message}`), {
      module: 'calendar_sync',
      code: 'calendar_sync.connection_notification_failed',
      attributes,
    })
  }
}
