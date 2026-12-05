import { linkShipmentForCompletedPacking } from '../lib/packingShipmentLink'

export const metadata = {
  event: 'wms.packing.completed',
  persistent: true,
  id: 'sales:wms-packing-completed-shipment',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  await linkShipmentForCompletedPacking(payload, ctx)
}
