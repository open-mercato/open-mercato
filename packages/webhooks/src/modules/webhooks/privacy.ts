import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
<<<<<<< HEAD
=======
  operationalRetention: [
    {
      key: 'webhooks:retention-prune',
      name: 'Webhooks operational retention prune',
      description:
        'Prunes terminal webhook deliveries and inbound webhook ingestions past their retention windows on an installation-wide daily schedule, and clears expired previous signing secrets.',
      tables: ['webhook_deliveries', 'webhook_ingestions', 'webhooks'],
      envVars: [
        'OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS',
        'OM_WEBHOOKS_WEBHOOK_INGESTIONS_RETENTION_DAYS',
      ],
    },
  ],
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  dataClasses: [],
  exemptTables: {
    webhook_deliveries: {
      reason: 'Operational outbound webhook delivery logs and retry payloads age-bounded under operational retention; no direct subject erasure.',
    },
    webhook_inbound_configs: {
      reason: 'Inbound webhook endpoint configuration and integration mappings; no personal data.',
    },
    webhook_inbound_receipts: {
      reason: 'Keep deduplication keys and delivery state indefinitely. A signed delivery may have no verified expiry. Payloads and headers age out separately in webhook_ingestions.',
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
