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
