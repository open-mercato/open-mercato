import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { notificationTypes } from '../notifications'

const logger = createLogger('data_exit').child({ component: 'notifications' })

export type DataExitRunEventPayload = {
  runId: string
  tenantId: string
  organizationId: string | null
  status: string
  requestedByUserId: string | null
  errorCode?: string | null
  resumed?: boolean
  totals?: { records: number; files: number; bytes: number; parts: number } | null
}

type ResolverContext = { resolve: <T = unknown>(name: string) => T }

export async function notifyRequester(
  type: 'data_exit.run.completed' | 'data_exit.run.failed',
  payload: DataExitRunEventPayload,
  ctx: ResolverContext,
): Promise<void> {
  if (!payload.requestedByUserId) return
  const typeDef = notificationTypes.find((entry) => entry.type === type)
  if (!typeDef) return
  try {
    const em = ctx.resolve<EntityManager>('em')
    const scopes = (await em.getConnection().execute(
      `select requester.tenant_id as "tenantId", requester.organization_id as "organizationId"
       from data_exit_runs as run
       join users as requester on requester.id = run.requested_by_user_id
       where run.id = ? and run.tenant_id = ?
         and run.organization_id is not distinct from ? and run.deleted_at is null
         and requester.id = ? and requester.deleted_at is null and requester.tenant_id is not null`,
      [payload.runId, payload.tenantId, payload.organizationId, payload.requestedByUserId],
    )) as Array<{ tenantId: string; organizationId: string | null }>
    const scope = scopes[0]
    if (!scope) return

    const service = resolveNotificationService(ctx)
    await service.create(
      buildNotificationFromType(typeDef, {
        recipientUserId: payload.requestedByUserId,
        bodyVariables: {
          status: payload.status,
          records: String(payload.totals?.records ?? 0),
          parts: String(payload.totals?.parts ?? 0),
          errorCode: payload.errorCode ?? '',
        },
        sourceEntityType: 'data_exit:data_exit_run',
        sourceEntityId: payload.runId,
        linkHref: `/backend/config/data-exit/${payload.runId}`,
      }),
      scope,
    )
  } catch (error) {
    logger.error('Failed to notify the data exit requester', { err: error, type })
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.notification_failed' })
  }
}
