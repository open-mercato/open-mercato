import type { EntityManager } from '@mikro-orm/postgresql'
import type { IntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import type { CalendarConnection } from '../data/entities'
import { CALENDAR_CONNECTION_LOG_SCOPE } from './log-scope'

export async function readConnectionCounts(
  em: EntityManager,
  logService: Pick<IntegrationLogService, 'countErrorsByEntity'> | undefined,
  tenantId: string,
  connections: Pick<CalendarConnection, 'id' | 'providerKey' | 'organizationId' | 'lastFullSyncAt'>[],
) {
  const targets = connections.flatMap(connection => connection.organizationId ? [{
    entityId: connection.id,
    organizationId: connection.organizationId,
    integrationId: `channel_${connection.providerKey}`,
    createdFrom: connection.lastFullSyncAt,
  }] : [])
  if (!targets.length) return { privacy: new Map<string, number>(), failures: new Map<string, number>() }

  const rows = await em.getConnection().execute<{ connection_id: string; total: number }[]>(
    `select links.connection_id, count(*)::int as total
     from calendar_sync_event_links as links
     join jsonb_to_recordset(?::jsonb) as targets("organizationId" uuid, "entityId" uuid)
       on links.organization_id = targets."organizationId" and links.connection_id = targets."entityId"
     where links.tenant_id = ? and links.deleted_at is null and links.last_error = 'privacy_changed_kept'
     group by links.connection_id`,
    [JSON.stringify(targets), tenantId],
  )
  const failures = await logService?.countErrorsByEntity(
    { tenantId, scopeEntityType: CALENDAR_CONNECTION_LOG_SCOPE, code: 'calendar_sync.inbound_event_failed' },
    targets,
  )
  return {
    privacy: new Map(rows.map(row => [row.connection_id, row.total])),
    failures: failures ?? new Map<string, number>(),
  }
}
