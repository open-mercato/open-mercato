import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'sales.document.detail.order:details': {
    widgetId: 'wms.injection.sales-order-stock-context',
    priority: 80,
  },
  'data-table:sales.order.items:columns': {
    widgetId: 'wms.injection.order-items-stock-column',
    priority: 50,
  },
}

export default injectionTable
