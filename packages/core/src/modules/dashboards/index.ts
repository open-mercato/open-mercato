import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'dashboards',
  optionalRequires: ['ai_assistant'],
  title: 'Admin Dashboards',
  version: '0.1.0',
  description: 'Configurable admin dashboard with module-provided widgets.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

export { features } from './acl'
