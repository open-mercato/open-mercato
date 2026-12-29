import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'branding_profiles',
  title: 'Per-Tenant Branding',
  version: '0.1.0',
  description: 'Per-tenant product name, light/dark logos, and WCAG-validated brand colors for backend, portal, and login shells.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
}

export { features } from './acl'
