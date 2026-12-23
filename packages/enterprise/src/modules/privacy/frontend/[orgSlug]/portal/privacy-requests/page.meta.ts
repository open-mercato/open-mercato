import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata: PageMetadata = {
  requireCustomerAuth: true,
  requireCustomerFeatures: ['portal.privacy_requests.submit'],
  titleKey: 'privacy.portal.title',
  title: 'Request data removal',
  nav: {
    label: 'Privacy requests',
    labelKey: 'privacy.portal.nav',
    group: 'account',
    order: 90,
  },
}

export default metadata
