// Invalidates the wms AvailabilityProvider's read-through cache
// (`availabilityCache.ts`) whenever an inventory balance or lot changes.
// Ephemeral (`persistent: false`) — cache invalidation is a real-time
// housekeeping concern, not something that needs retry/audit semantics; the
// cache's own 60s TTL is the backstop if an event is ever lost.
//
// `wms.*` does NOT match `wms.inventory_balance.created` (single-segment
// matcher) — `wms.inventory_*.*` matches all three CRUD actions
// (created/updated/deleted) for `wms.inventory_balance.*`, `wms.inventory_lot.*`,
// and related `wms.inventory_*` records in one subscriber.

import { invalidateWmsAvailabilityCache } from '../lib/availabilityCache'

export const metadata = {
  event: 'wms.inventory_*.*',
  persistent: false,
  id: 'wms:invalidate-availability-cache',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const data = (payload ?? {}) as Record<string, unknown>
  const tenantId =
    typeof data.tenantId === 'string' && data.tenantId.length > 0 ? data.tenantId : ctx.tenantId ?? null
  await invalidateWmsAvailabilityCache(ctx, tenantId)
}
