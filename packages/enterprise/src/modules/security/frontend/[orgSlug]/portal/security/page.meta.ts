import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata: PageMetadata = {
  requireCustomerAuth: true,
  requireCustomerFeatures: ['portal.security.mfa.manage'],
  titleKey: 'security.portal.nav.security',
  title: 'Security',
  nav: {
    label: 'Security',
    labelKey: 'security.portal.nav.security',
    group: 'account',
    order: 20,
    icon: 'shield-check',
  },
}

export default metadata
