import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'data-table:sales.shipments:columns': [
    {
      widgetId: 'shipping_carriers.injection.tracking-column',
      priority: 40,
    },
    {
      widgetId: 'shipping_carriers.injection.tracking-status-badge',
      priority: 45,
    },
  ],
  'data-table:sales.orders:row-actions': [
    {
      widgetId: 'shipping_carriers.injection.create-shipment-button',
      priority: 30,
    },
  ],
  'detail:sales.order:shipping': [
    {
      widgetId: 'shipping_carriers.injection.order-carrier-shipments',
      priority: 40,
    },
  ],
}

export default injectionTable
