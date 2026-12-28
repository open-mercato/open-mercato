import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'customers',
  title: 'Customer Relationship Management',
  version: '0.1.0',
  description: 'Core CRM capabilities for people, companies, deals, and activities.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['progress', 'dictionaries', 'feature_toggles'],
  optionalRequires: ['attachments', 'communication_channels', 'currencies', 'example', 'messages', 'perspectives', 'resources', 'staff', 'translations'],
  ejectable: true,
}

export { features } from './acl'
