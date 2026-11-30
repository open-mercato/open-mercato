import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { E } from '#generated/entities.ids.generated'
import {
  WMS_ORDER_RESERVATION_LABELS,
  type WmsOrderReservationLabels,
} from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { batchLoadById } from '@open-mercato/core/modules/wms/lib/listLabelLookup'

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

export function register(container: AppContainer): void {
  container.register({
    [WMS_ORDER_RESERVATION_LABELS]: asValue(loadSalesOrderReservationLabels),
  })
}
