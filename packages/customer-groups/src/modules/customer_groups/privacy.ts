import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customer_groups.credit_retention',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Credit accounts and ledger entries follow reconciliation, disputes and accounting obligations.',
      },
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
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Membership records follow the controller’s eligibility and customer relationship needs. The audit log retains command replay data under its own retention policy.',
      },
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
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Cart and checkout reference retained commercial approval records. Subject erasure clears the subject’s decision notes and deletes the e-mail delivery rows of a portal user.',
      },
      subjectKinds: ['customer_accounts:user', 'auth:user'],
      identifierKinds: ['portal_user_id', 'user_id'],
      tables: ['customer_purchase_approvals', 'customer_purchase_approval_email_deliveries'],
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
