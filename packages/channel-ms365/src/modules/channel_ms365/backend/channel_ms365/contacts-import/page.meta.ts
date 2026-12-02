import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata: PageMetadata = {
  requireAuth: true,
  requireFeatures: ['channel_ms365.contacts.import'],
  pageTitle: 'Import contacts from Outlook',
  pageTitleKey: 'channel_ms365.contactsImport.title',
  pageGroup: 'Customers',
  pageGroupKey: 'customers.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'People', labelKey: 'customers.nav.people', href: '/backend/customers/people' },
  ],
}

export default metadata
