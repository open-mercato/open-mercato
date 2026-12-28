import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    availability_policies: {
      reason: 'Store and product/variant stock availability policies (backorder rules, thresholds, and order quantity limits); no personal data.',
    },
    availability_reservations: {
      reason: 'Checkout stock holds: ids, quantities, statuses and reason codes only; no personal data.',
    },
  },
}

export default privacy
