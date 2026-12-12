import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    customer_credit_accounts: {
      reason: 'Company-level commercial credit limits and hold flags keyed by tenant/organization-scoped customer references (spec §6.5 company-first: the account belongs to the company entity), retained with the financial history of orders and invoices. No copied buyer, contact or address data; the only free-text column, hold_reason, is encrypted at rest. Data-subject export and erasure for these rows follow when customer_groups declares its privacy handler; none exists yet.',
    },
    customer_credit_ledger_entries: {
      reason: 'Append-only financial ledger of credit reservations, releases, settlements and adjustments with tenant/organization-scoped account, order and staff references, retained with financial history. No copied buyer, contact or address data; the only free-text column, note, is encrypted at rest. Data-subject export and erasure for these rows follow when customer_groups declares its privacy handler; none exists yet.',
    },
  },
}

export default privacy
