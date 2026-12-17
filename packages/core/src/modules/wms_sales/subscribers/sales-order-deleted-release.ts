import { releaseInventoryForDeletedOrder } from '../lib/salesOrderInventoryAutomation'

export const metadata = {
  event: 'sales.order.deleted',
  persistent: true,
  id: 'wms:sales-order-deleted-release',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

type SalesOrderDeletedPayload = {
  orderId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

export default async function handle(payload: SalesOrderDeletedPayload, ctx: SubscriberContext) {
  await releaseInventoryForDeletedOrder(payload, ctx)
}
