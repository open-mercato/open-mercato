import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const metadata = {
  event: 'customer_accounts.role.updated',
  persistent: false,
  id: 'customer_accounts:query-index-reindex-role-updated',
}

type Payload = {
  id?: string
  tenantId?: string | null
  organizationId?: string | null
}

type EventBus = { emitEvent: (name: string, body: unknown, options?: unknown) => Promise<void> }
type HandlerContext = { resolve: <T = unknown>(name: string) => T }

export default async function handle(payload: Payload, ctx: HandlerContext) {
  const roleId = typeof payload?.id === 'string' ? payload.id : null
  const tenantId = typeof payload?.tenantId === 'string' ? payload.tenantId : null
  if (!roleId || !tenantId) return
  let bus: EventBus | null = null
  try {
    bus = ctx.resolve<EventBus>('eventBus')
  } catch (error) {
    reportTelemetryError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_event_bus_unavailable',
      attributes: { action: 'updated' },
    })
    bus = null
  }
  if (!bus) return
  await bus.emitEvent(
    'query_index.upsert_one',
    {
      entityType: 'customer_accounts:customer_role',
      recordId: roleId,
      organizationId: payload.organizationId ?? null,
      tenantId,
      crudAction: 'updated',
      coverageBaseDelta: 0,
    },
    {
      tenantId,
      organizationId: payload.organizationId ?? null,
    },
  ).catch((error) => {
    reportTelemetryError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_emit_failed',
      attributes: { action: 'updated' },
    })
  })
}
