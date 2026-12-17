import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customer_groups.credit_retention',
      subjectKinds: ['auth:user', 'customers:person'],
      identifierKinds: ['user_id', 'person_id'],
      tables: ['customer_credit_accounts', 'customer_credit_ledger_entries'],
      handler: 'customerCreditPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
    {
      id: 'customer_groups.memberships',
      subjectKinds: ['customers:person', 'auth:user'],
      identifierKinds: ['person_id', 'user_id'],
      tables: ['customer_group_memberships'],
      handler: 'customerGroupsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase', 'retention'],
    },
    {
      id: 'customer_groups.purchase_approvals',
      subjectKinds: ['customer_accounts:user', 'auth:user'],
      identifierKinds: ['portal_user_id', 'user_id'],
      tables: ['customer_purchase_approvals'],
      handler: 'customerPurchaseApprovalPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
  ],
  exemptTables: {
    customer_groups: {
      reason: 'Customer group catalog configuration; no personal data.',
    },
    customer_group_terms: {
      reason: 'Commercial group terms configuration; no personal data.',
    },
  },
}

export default privacy
