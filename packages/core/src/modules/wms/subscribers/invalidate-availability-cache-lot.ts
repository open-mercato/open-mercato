// Invalidates the wms availability read-through cache when an inventory lot
// changes; `isLotEligible` (held/quarantined/expired lots) feeds the cached
// sellable quantity. Same ephemeral contract as `invalidate-availability-cache.ts`;
// the 60s TTL is the backstop.

import invalidateAvailabilityCache from './invalidate-availability-cache'

export const metadata = {
  event: 'wms.inventory_lot.*',
  persistent: false,
  id: 'wms:invalidate-availability-cache-lot',
}

export default async function handle(
  payload: unknown,
  ctx: Parameters<typeof invalidateAvailabilityCache>[1],
): Promise<void> {
  await invalidateAvailabilityCache(payload, ctx)
}
