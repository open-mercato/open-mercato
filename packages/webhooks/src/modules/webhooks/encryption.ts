import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'webhooks:webhook_entity',
    fields: [
      { field: 'secret' },
      { field: 'previous_secret' },
      { field: 'custom_headers' },
      { field: 'url' },
      { field: 'strategy_config' },
    ],
  },
  {
    entityId: 'webhooks:webhook_delivery_entity',
    fields: [
      { field: 'target_url' },
      { field: 'error_message' },
      { field: 'payload' },
      { field: 'response_body' },
      { field: 'response_headers' },
    ],
  },
  {
    entityId: 'webhooks:webhook_ingestion_entity',
    fields: [
      { field: 'payload' },
      { field: 'headers' },
    ],
  },
]

export default defaultEncryptionMaps
