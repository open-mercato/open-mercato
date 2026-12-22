import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'database_usage',
  title: 'Database Usage',
  version: '0.1.0',
  description: 'Installation-wide PostgreSQL storage visibility and module retention guidance.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
}

export { features } from './acl'
