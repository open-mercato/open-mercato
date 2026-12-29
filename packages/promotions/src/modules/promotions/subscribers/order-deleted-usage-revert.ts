import { handleOrderUsageRevert, type OrderUsageSubscriberContext } from './order-cancelled-usage-revert'

/**
 * SPEC-055 §Order Lifecycle Usage Subscribers (Release 5 PR1b). Deleting an order frees its
 * promotion budget and code usage the same way cancelling it does. A delete redelivered after
 * an undo restored the order is skipped, because the order row exists again.
 */
export const metadata = {
  event: 'sales.order.deleted',
  persistent: true,
  id: 'promotions:order-deleted-usage-revert',
}

export default async function handle(payload: unknown, ctx: OrderUsageSubscriberContext): Promise<void> {
  return handleOrderUsageRevert(payload, ctx, { eventId: 'sales.order.deleted' })
}
