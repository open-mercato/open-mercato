import type { SubscriberContext } from '@open-mercato/events'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'

export const metadata = {
  event: 'customer_accounts.user.deleted',
  persistent: false,
  id: 'customer_accounts:query-index-reindex-deleted',
}

type Payload = {
  id?: string
  tenantId?: string | null
  organizationId?: string | null
}

type EventBus = { emitEvent: (name: string, body: unknown, options?: unknown) => Promise<void> }
type HandlerContext = Pick<SubscriberContext, 'resolve' | 'eventScope'>

export default async function handle(payload: Payload, ctx: HandlerContext) {
  const userId = typeof payload?.id === 'string' ? payload.id : null
  const tenantId = typeof payload?.tenantId === 'string' ? payload.tenantId : null
  if (!userId || !tenantId) return
  const organizationId = payload.organizationId ?? null
  if (hasDatabaseInferredTenant(ctx)) return
  if (ctx.eventScope) {
    if (
      ctx.eventScope.allowAllTenants
      || ctx.eventScope.tenantId !== tenantId
      || ctx.eventScope.organizationId !== organizationId
    ) {
      return
    }
  }
  let bus: EventBus | null = null
  try {
    bus = ctx.resolve<EventBus>('eventBus')
  } catch {
    bus = null
  }
  if (!bus) return
  await bus.emitEvent(
    'query_index.delete_one',
    {
      entityType: 'customer_accounts:customer_user',
      recordId: userId,
      organizationId,
      tenantId,
    },
    {
      tenantId,
      organizationId,
    },
  ).catch(() => undefined)
}
