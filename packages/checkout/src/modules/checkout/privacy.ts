import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    checkout_link_slug_owners: {
      reason: 'Public checkout URL reservation keys and tenant/organization ownership; no payer fields or customer-subject references',
    },
  },
}

export default privacy
