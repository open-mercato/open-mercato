import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { E } from '#generated/entities.ids.generated'
import {
  WMS_ORDER_RESERVATION_LABELS,
  WMS_SALES_ORDER_SCOPE_LOOKUP,
  type WmsOrderReservationLabels,
  type WmsSalesOrderScopeLookup,
} from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { batchLoadById } from '@open-mercato/core/modules/wms/lib/listLabelLookup'
import { loadOrderViaQueryEngine } from './lib/salesOrderInventoryAutomation'

export const loadSalesOrderReservationLabels: WmsOrderReservationLabels = async (ctx, ids) => {
  const rows = await batchLoadById(
    ctx,
    E.sales.sales_order,
    ids,
    ['id', 'order_number'],
    'reservation-source',
  )
  const labels = new Map<string, string>()
  for (const [id, row] of rows) {
    const label = typeof row.order_number === 'string' ? row.order_number.trim() : ''
    if (label) labels.set(id, label)
  }
  return labels
}

export const checkScopedSalesOrderExists: WmsSalesOrderScopeLookup = async (orderId, scope, resolver) => {
  const order = await loadOrderViaQueryEngine(
    { resolve: <T>(name: string) => resolver.resolve(name) as T },
    orderId,
    scope,
  )
  return order !== null
}

export function register(container: AppContainer): void {
  container.register({
    [WMS_ORDER_RESERVATION_LABELS]: asValue(loadSalesOrderReservationLabels),
    [WMS_SALES_ORDER_SCOPE_LOOKUP]: asValue(checkScopedSalesOrderExists),
  })
}

defineProcessDiRegistrar(register)
