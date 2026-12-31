import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'workflows:workflow_instance',
    fields: [
      { field: 'context' },
      { field: 'pending_transition' },
    ],
  },
  {
    entityId: 'workflows:workflow_event',
    fields: [
      { field: 'event_data' },
    ],
  },
  {
    entityId: 'workflows:workflow_definition_draft',
    fields: [
      { field: 'definition' },
    ],
  },
]

export default defaultEncryptionMaps
