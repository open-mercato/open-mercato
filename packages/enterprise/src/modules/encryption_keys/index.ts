import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo & { id: string; enterprise: boolean } = {
  id: 'encryption_keys',
  name: 'encryption_keys',
  title: 'Enterprise Cloud KMS Key Custody',
  version: '0.1.0',
  description: 'Commercial envelope key store, deployment bindings, and protected KMS maintenance lifecycle.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  enterprise: true,
}
