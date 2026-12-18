import { handleOrderUsageReinstate, type OrderUsageReinstateContext } from './order-confirmed-usage-reinstate'

/**
 * SPEC-055 §Order Lifecycle Usage Subscribers (Release 5 PR1c, D-R5-PR4, D-R5-PR7). `sales` emits
 * `sales.order.revived` whenever an order leaves a cancelled status, to any live status, or when the
 * undo of a delete restores a live order. The shared handler reinstates the order's reverted usage
 * and refuses a revival no cap or budget can back.
 */
export const metadata = {
  event: 'sales.order.revived',
  persistent: true,
  id: 'promotions:order-revived-usage-reinstate',
}

export default async function handle(payload: unknown, ctx: OrderUsageReinstateContext): Promise<void> {
  return handleOrderUsageReinstate(payload, ctx, { eventId: 'sales.order.revived' })
}
