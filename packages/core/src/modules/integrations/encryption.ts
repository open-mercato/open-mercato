import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'integrations:integration_credentials',
    fields: [{ field: 'credentials' }],
  },
  {
    entityId: 'integrations:integration_log',
    fields: [{ field: 'message' }],
  },
]

export default defaultEncryptionMaps
