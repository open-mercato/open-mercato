import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'ledger',
  title: 'General Ledger',
  version: '0.1.0',
  description: 'Chart of accounts, double-entry journal posting, and fiscal period locking',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['currencies'],
  ejectable: true,
}
