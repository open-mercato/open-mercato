import { reconcileInventoryForUpdatedOrder } from '../lib/salesOrderInventoryAutomation'

export const metadata = {
  id: 'wms:sales-order-lines-reconcile-reservations',
  event: 'sales.document.totals.calculated',
  persistent: true,
}

export default async function handle(
  payload: { documentKind?: string; documentId?: string; tenantId?: string; organizationId?: string },
  context: Parameters<typeof reconcileInventoryForUpdatedOrder>[1] & { tenantId?: string | null; organizationId?: string | null; databaseTenantInferred?: boolean },
) {
  if (payload.documentKind !== 'order' || !payload.documentId || !payload.tenantId || !payload.organizationId) return
  if (context.databaseTenantInferred) return
  if ('tenantId' in context && context.tenantId !== payload.tenantId) return
  if ('organizationId' in context && context.organizationId !== payload.organizationId) return
  await reconcileInventoryForUpdatedOrder({
    orderId: payload.documentId,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }, context)
}
