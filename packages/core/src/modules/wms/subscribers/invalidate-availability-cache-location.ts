// Invalidates the wms availability read-through cache when a warehouse location
// changes; staging and dock stock is not sellable, so the type feeds the cached quantity.
// Same ephemeral contract as `invalidate-availability-cache.ts`; the 60s TTL is the backstop.

import invalidateAvailabilityCache from './invalidate-availability-cache'

export const metadata = {
  event: 'wms.location.updated',
  persistent: false,
  id: 'wms:invalidate-availability-cache-location',
}

export default async function handle(
  payload: unknown,
  ctx: Parameters<typeof invalidateAvailabilityCache>[1],
): Promise<void> {
  await invalidateAvailabilityCache(payload, ctx)
}
