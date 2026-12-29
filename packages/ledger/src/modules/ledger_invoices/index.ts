import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'ledger_invoices',
  title: 'Sales Invoice GL Posting',
  version: '0.1.0',
  description: 'Configures accounts for future sales invoice posting to the General Ledger.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['ledger', 'sales', 'currencies'],
  optionalRequires: ['configs'],
  ejectable: true,
}
