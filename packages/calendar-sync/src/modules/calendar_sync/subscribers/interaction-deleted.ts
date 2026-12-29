import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { handleUserDeletedInteraction } from '../lib/demotion'
import { createRuntimeDemotionDeps, type ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'subscriber:interaction-deleted' })

export const metadata = {
  event: 'customers.interaction.deleted',
  persistent: true,
  id: 'calendar_sync:interaction-deleted',
}

type InteractionDeletedPayload = {
  id?: string
  interactionId?: string
  tenantId?: string
  organizationId?: string
  syncOrigin?: string | null
}

export default async function handle(
  payload: InteractionDeletedPayload,
  ctx: ResolverLike,
): Promise<void> {
  if (payload.syncOrigin === 'calendar_sync') {
    return
  }
  const interactionId = payload.interactionId ?? payload.id
  const tenantId = payload.tenantId
  const organizationId = payload.organizationId
  if (!interactionId || !tenantId || !organizationId) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  const deps = createRuntimeDemotionDeps(ctx, em)
  const res = await handleUserDeletedInteraction(deps, {
    tenantId,
    organizationId,
    interactionId,
    syncOrigin: payload.syncOrigin ?? null,
  })
  logger.debug('Processed interaction deleted subscriber', {
    interactionId,
    handled: res.handled,
    detached: res.detachedLinkIds.length,
  })
}
