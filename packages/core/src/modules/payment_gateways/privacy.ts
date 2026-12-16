import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'payment_gateways.transactions',
      subjectKinds: [],
      tables: ['gateway_transactions', 'gateway_payment_operations'],
      handler: 'paymentGatewaysPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 35,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    gateway_session_initializations: {
      reason: 'Operational payment session initialization claims; age-bounded, no personal data.',
    },
    gateway_webhook_events: {
      reason: 'Operational payment webhook deduplication ledger; age-bounded, no personal data.',
    },
  },
}

export default privacy
