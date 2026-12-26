import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'resources',
  title: 'Resource planning',
  version: '0.1.0',
  description: 'Assets and resources with scheduling policies.',
  author: 'Open Mercato Team',
  license: 'MIT',
  ejectable: true,
  requires: ['entities'],
  optionalRequires: ['dictionaries', 'planner'],
}

export { features } from './acl'
