import type { SearchModuleConfig } from '@open-mercato/shared/modules/search'

export const searchConfig: SearchModuleConfig = {
  entities: [
    {
      entityId: 'phone_calls:phone_call',
      enabled: false,
      fieldPolicy: {
        literalSearchFields: ['external_call_id', 'external_conversation_id', 'provider_key'],
        enumFields: ['direction', 'status', 'ingest_status'],
      },
      aclFeatures: ['phone_calls.view'],
    },
  ],
}

export default searchConfig
export const config = searchConfig
