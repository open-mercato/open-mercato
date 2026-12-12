import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customer_groups.memberships',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id'],
      tables: ['customer_group_memberships'],
      handler: 'customerGroupsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    customer_credit_accounts: {
      reason: 'Commercial credit limits and hold flags keyed by a tenant/organization-scoped customer reference: the company entity, or the person when the buyer has no company (spec §6.5 company-first), retained with the financial history of orders and invoices. No copied buyer, contact or address data; the only free-text column, hold_reason, can hold personal data and is encrypted at rest. Exempt until customer_groups declares a privacy handler for credit data; that handler is not part of this release step.',
    },
    customer_credit_ledger_entries: {
      reason: 'Append-only financial ledger of credit reservations, releases, settlements and adjustments with tenant/organization-scoped account, order and staff references, retained with financial history. No copied buyer, contact or address data; the only free-text column, note, can hold personal data and is encrypted at rest. Exempt until customer_groups declares a privacy handler for credit data; that handler is not part of this release step.',
    },
    customer_groups: {
      reason: 'Customer group catalog configuration; no personal data.',
    },
    customer_group_terms: {
      reason: 'Commercial group terms configuration; no personal data.',
    },
  },
}

export default privacy
