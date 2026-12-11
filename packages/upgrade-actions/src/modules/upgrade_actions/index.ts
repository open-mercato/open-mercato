import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'upgrade_actions',
  title: 'Upgrade actions',
  version: '0.1.0',
  description: 'Discovers and runs release upgrade actions through the backoffice, API and CLI.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['configs', 'directory'],
}
