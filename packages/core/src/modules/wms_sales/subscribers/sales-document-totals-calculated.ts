import { matchingOrganizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { reconcileInventoryForUpdatedOrder } from '../lib/salesOrderInventoryAutomation'

export const metadata = {
  id: 'wms:sales-order-lines-reconcile-reservations',
  event: 'sales.document.totals.calculated',
  persistent: true,
}

export default async function handleOrderTotals(
  payload: Parameters<typeof reconcileInventoryForUpdatedOrder>[0],
  context: Parameters<typeof reconcileInventoryForUpdatedOrder>[1],
) {
  if (payload.documentKind !== 'order' || !payload.documentId) return
  const scope = matchingOrganizationEventScope(context, payload)
  if (!scope.tenantId || !scope.organizationId) return
  await reconcileInventoryForUpdatedOrder({
    ...scope,
    documentKind: 'order',
    documentId: payload.documentId,
  }, context)
}
