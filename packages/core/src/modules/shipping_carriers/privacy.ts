import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'shipping_carriers.shipments',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Shipment records follow fulfillment, delivery dispute and recordkeeping needs.',
      },
      subjectKinds: [],
      tables: ['carrier_shipments'],
      handler: 'shippingCarriersPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 45,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    carrier_shipment_idempotency_keys: {
      reason: 'Operational shipment creation idempotency keys; age-bounded, no standalone personal archive.',
    },
    carrier_webhook_events: {
      reason: 'Operational carrier webhook deduplication ledger; age-bounded, no personal data.',
    },
  },
}

export default privacy
