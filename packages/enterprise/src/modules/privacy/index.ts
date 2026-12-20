import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'privacy',
  title: 'Privacy Requests',
  version: '0.1.0',
  optionalRequires: ['attachments', 'configs', 'customer_accounts', 'data_exit', 'scheduler'],
  description: 'Enterprise privacy request intake, verification, double confirmation, and Data Exit governance inbox.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
}

export default metadata
