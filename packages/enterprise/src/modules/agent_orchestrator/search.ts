import type { SearchModuleConfig } from '@open-mercato/shared/modules/search'

export const searchConfig: SearchModuleConfig = {
  entities: [
    {
      entityId: 'agent_orchestrator:process_instance',
      enabled: false,
      fieldPolicy: {
        literalSearchFields: ['idempotency_key'],
      },
      aclFeatures: ['agent_orchestrator.processes.view'],
    },
  ],
}

export default searchConfig
export const config = searchConfig
