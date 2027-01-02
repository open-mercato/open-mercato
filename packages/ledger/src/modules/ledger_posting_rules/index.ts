import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'ledger_posting_rules',
  title: 'Ledger Posting Rules',
  version: '0.1.0',
  description:
    'Cost centres, default account rules and posting settings per organization (configuration only).',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['ledger', 'ledger_dimensions'],
  ejectable: true,
}
