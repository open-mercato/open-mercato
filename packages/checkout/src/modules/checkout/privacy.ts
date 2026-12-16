import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'checkout.transactions',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id', 'email'],
      tables: ['checkout_transactions'],
      handler: 'checkoutPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 30,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase', 'retention'],
      retentionSetting: 'checkout.retention.completedPaymentsDays',
    },
<<<<<<< HEAD
=======
    {
      id: 'checkout.sessions',
      subjectKinds: ['customers:person', 'customer_accounts:user'],
      identifierKinds: ['person_id', 'portal_user_id', 'email'],
      tables: ['checkout_sessions'],
      handler: 'checkoutSessionPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 30,
      supportedEraseModes: ['anonymize'],
      capabilities: ['export', 'erase'],
    },
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
  ],
  exemptTables: {
    checkout_links: {
      reason: 'Merchant pay-link configuration; no buyer personal data.',
    },
    checkout_link_templates: {
      reason: 'Merchant pay-link template configuration; no buyer personal data.',
    },
    checkout_link_slug_owners: {
      reason: 'Public checkout URL reservation keys and tenant/organization ownership; no payer fields or customer-subject references',
    },
  },
}

export default privacy
