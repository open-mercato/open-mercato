import { handleOrderCreditLifecycle } from '../lib/orderCreditLifecycle'

export const metadata = {
  event: 'sales.order.deleted',
  persistent: true,
  id: 'customer_groups:order-deleted-credit',
}

export default async function handle(
  payload: unknown,
  ctx: Parameters<typeof handleOrderCreditLifecycle>[1],
): Promise<void> {
  await handleOrderCreditLifecycle(payload, ctx, 'deleted')
}
