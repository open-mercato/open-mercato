import type { SubscriberContext } from '@open-mercato/events'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const metadata = {
  event: 'customer_accounts.role.deleted',
  persistent: false,
  id: 'customer_accounts:query-index-reindex-role-deleted',
}

type Payload = {
  id?: string
  tenantId?: string | null
  organizationId?: string | null
}

type EventBus = { emitEvent: (name: string, body: unknown, options?: unknown) => Promise<void> }
type HandlerContext = Pick<SubscriberContext, 'resolve' | 'eventScope'>

export default async function handle(payload: Payload, ctx: HandlerContext) {
  const roleId = typeof payload?.id === 'string' ? payload.id : null
  const tenantId = typeof payload?.tenantId === 'string' ? payload.tenantId : null
  if (!roleId || !tenantId) return
  const organizationId = payload.organizationId ?? null
  if (
    !ctx.eventScope
    || hasDatabaseInferredTenant(ctx)
    || ctx.eventScope.allowAllTenants
    || ctx.eventScope.tenantId !== tenantId
    || ctx.eventScope.organizationId !== organizationId
  ) {
    return
  }
  let bus: EventBus | null = null
  try {
    bus = ctx.resolve<EventBus>('eventBus')
  } catch (error) {
    reportTelemetryError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_event_bus_unavailable',
      attributes: { action: 'deleted' },
    })
    bus = null
  }
  if (!bus) return
  await bus.emitEvent(
    'query_index.delete_one',
    {
      entityType: 'customer_accounts:customer_role',
      recordId: roleId,
      organizationId,
      tenantId,
    },
    {
      tenantId,
      organizationId,
    },
  ).catch((error) => {
    reportTelemetryError(error, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_emit_failed',
      attributes: { action: 'deleted' },
    })
  })
}
