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
      labelKey: 'checkout.privacy.classes.transactions',
    },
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
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Merchants determine checkout session retention based on their operational and legal obligations. Subject erasure remains available through the checkout session privacy handler.',
      },
    },
  ],
  exemptTables: {
    checkout_links: {
      reason: 'Merchant pay-link configuration; no buyer personal data.',
    },
    checkout_link_templates: {
      reason: 'Merchant pay-link template configuration; no buyer personal data.',
    },
    checkout_link_cart_templates: {
      reason: 'Merchant cart-template lines for simple checkout links; no buyer personal data.',
    },
    checkout_session_events: {
      reason: 'Checkout session audit trail redacted at write time: ids, codes and statuses only (§4.2, §13); no buyer personal data.',
    },
    checkout_session_attempts: {
      reason: 'Submit attempt replay record: ids, outcome and a PII-free terminal result (§4.5); no buyer personal data.',
    },
    checkout_link_slug_owners: {
      reason: 'Public checkout URL reservation keys and tenant/organization ownership; no payer fields or customer-subject references',
    },
  },
}

export default privacy
