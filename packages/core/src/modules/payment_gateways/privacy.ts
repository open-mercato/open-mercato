import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'payment_gateways:retention-prune',
      name: 'Payment gateways operational retention prune',
      description:
        'Clears provider session payloads on failed, cancelled, and expired gateway transactions past their retention window on an installation-wide daily schedule.',
      tables: ['gateway_transactions'],
      envVars: ['OM_PAYMENT_GATEWAYS_GATEWAY_TRANSACTIONS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'payment_gateways.transactions',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['payment_gateways:retention-prune'],
        reason: 'The schedule clears aged provider session payloads on terminal transactions. The controller manages transaction and operation records.',
      },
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
