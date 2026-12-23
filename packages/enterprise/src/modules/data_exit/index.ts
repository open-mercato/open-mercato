import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo & { id: string; enterprise: boolean } = {
  id: 'data_exit',
  version: '0.1.0',
  enterprise: true,
  requires: ['attachments', 'notifications'],
  optionalRequires: ['scheduler'],
}

export { features } from './acl'
