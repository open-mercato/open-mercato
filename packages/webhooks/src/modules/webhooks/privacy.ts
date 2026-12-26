import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'webhooks:retention-prune',
      name: 'Webhooks operational retention prune',
      description:
        'Prunes terminal webhook deliveries, inbound webhook ingestions, and completed inbound webhook receipts past their retention windows on an installation-wide daily schedule, and clears expired previous signing secrets.',
      tables: ['webhook_deliveries', 'webhook_ingestions', 'webhook_inbound_receipts'],
      envVars: [
        'OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS',
        'OM_WEBHOOKS_WEBHOOK_INGESTIONS_RETENTION_DAYS',
        'OM_WEBHOOKS_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS',
      ],
    },
  ],
  dataClasses: [],
  exemptTables: {
    webhook_deliveries: {
      reason: 'Operational outbound webhook delivery logs and retry payloads age-bounded under operational retention; no direct subject erasure.',
    },
    webhook_inbound_configs: {
      reason: 'Inbound webhook endpoint configuration and integration mappings; no personal data.',
    },
    webhook_inbound_receipts: {
      reason: 'Operational inbound webhook deduplication receipts and delivery claim leases age-bounded under operational retention; no personal data.',
    },
    webhook_ingestions: {
      reason: 'Operational inbound webhook ingestion logs and payloads age-bounded under operational retention; no direct subject erasure.',
    },
    webhooks: {
      reason: 'Outbound webhook endpoint subscriptions, target URLs, and signing configuration; no personal data.',
    },
  },
}

export default privacy
