import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'wms_customers',
  title: 'WMS Customers Integration',
  version: '0.1.0',
  description: 'Validates inbound vendor references and displays vendor names using Customers.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['wms', 'customers'],
}
