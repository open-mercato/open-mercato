import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'guided_tours',
  title: 'Guided Tours',
  version: '0.1.0',
  description: 'Stable UI anchors, standalone in-app guided tours, and an embedded tutorial host protocol.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

export { features } from './acl'
