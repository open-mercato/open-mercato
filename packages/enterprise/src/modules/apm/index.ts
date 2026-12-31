import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'apm',
  title: 'Performance Monitoring',
  version: '0.1.0',
  optionalRequires: ['configs'],
  description: 'Lightweight Enterprise Application Performance Monitoring backed by an external PostgreSQL database.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
}

export { features } from './acl'
