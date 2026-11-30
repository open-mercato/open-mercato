import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'upgrade_actions',
  title: 'Upgrade actions',
  version: '0.1.0',
  description: 'Shows and applies pending release upgrade actions in the backoffice.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['configs', 'directory'],
}
