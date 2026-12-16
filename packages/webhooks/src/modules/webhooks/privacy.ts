import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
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
