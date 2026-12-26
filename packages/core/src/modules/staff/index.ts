import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'staff',
  title: 'Employees',
  version: '0.1.0',
  description: 'Teams, roles, and employee rosters.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['entities'],
  optionalRequires: ['attachments', 'currencies', 'dashboards', 'dictionaries', 'notifications', 'planner'],
  ejectable: true,
}

export { features } from './acl'
