import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo & { id: string; enterprise: boolean } = {
  id: 'backups',
  name: 'backups',
  title: 'Encrypted Backup and Recovery',
  version: '0.1.0',
  enterprise: true,
  description: 'Commercial encrypted resumable PostgreSQL backup and isolated recovery.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  optionalRequires: ['scheduler', 'progress', 'notifications'],
}

export { features } from './acl'
