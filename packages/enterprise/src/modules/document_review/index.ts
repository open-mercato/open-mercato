import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'document_review',
  title: 'Document Review',
  version: '0.1.0',
  description: 'Text-anchored review findings, review playbooks, and AI review tooling for Documents.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  requires: ['documents'],
}

export { features } from './acl'
