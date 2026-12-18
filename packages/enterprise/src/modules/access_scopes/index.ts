import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'access_scopes',
  title: 'Access Scopes',
  version: '0.1.0',
  description: 'Per-feature company scope, data restrictions, relationship rules, record sharing and field access.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  requires: ['audit_logs', 'dictionaries'],
  optionalRequires: ['customers', 'notifications'],
}

export { features } from './acl'
