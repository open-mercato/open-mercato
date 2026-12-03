import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata: PageMetadata = {
  requireCustomerAuth: true,
  requireCustomerFeatures: ['portal.quotes.view'],
  titleKey: 'sales.portal.quotes.detailTitle',
  title: 'Quote',
}

export default metadata
