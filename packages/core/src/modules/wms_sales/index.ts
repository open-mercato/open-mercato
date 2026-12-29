import type { ModuleInfo } from '@open-mercato/shared/modules/registry'
import { registerSalesOrderWarehouseAssignmentCommands } from '@open-mercato/core/modules/wms/commands/sales-order-assignment'
import './commands/re-run-reservation'

registerSalesOrderWarehouseAssignmentCommands()

export const metadata: ModuleInfo = {
  name: 'wms_sales',
  title: 'WMS Sales Integration',
  version: '0.1.0',
  description: 'Connects Sales orders to warehouse assignments and inventory reservations.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['wms', 'sales', 'catalog'],
  optionalRequires: ['notifications'],
}
