import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'calendar_sync',
  requires: ['communication_channels', 'integrations'],
  optionalRequires: ['customers', 'scheduler'],
  title: 'Calendar Sync',
  version: '0.1.0',
  description: 'Provider-neutral Calendar Sync Hub for two-way CRM calendar synchronization.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

export { features } from './acl'
