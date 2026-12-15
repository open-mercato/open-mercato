import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    sales_quote_recurrences: {
      reason: 'Internal billing schedule dates and frequency with tenant/organization-scoped quote references; no copied buyer, contact, address, or descriptive free-text payload.',
    },
    sales_order_recurrences: {
      reason: 'Internal billing schedule, lifecycle state, and opaque cancellation references with tenant/organization-scoped order references; cancelled_by_user_id is a staff audit reference retained with business history. No copied buyer, contact, address, or descriptive free-text payload.',
    },
    sales_recurring_periods: {
      reason: 'Internal billing-period ledger dates, factors, and tenant/organization-scoped order, invoice, and credit-memo references; no copied buyer, contact, address, or descriptive free-text payload. Retained with the parent financial history.',
    },
  },
}

export default privacy
