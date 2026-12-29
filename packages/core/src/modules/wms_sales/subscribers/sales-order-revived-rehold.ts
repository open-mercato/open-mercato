import { reholdInventoryForRevivedOrder } from '../lib/salesOrderInventoryAutomation'

export const metadata = {
  event: 'sales.order.revived',
  persistent: true,
  id: 'wms:sales-order-revived-rehold',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

type SalesOrderRevivedPayload = {
  orderId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

export default async function handle(payload: SalesOrderRevivedPayload, ctx: SubscriberContext) {
  await reholdInventoryForRevivedOrder(payload, ctx)
}
