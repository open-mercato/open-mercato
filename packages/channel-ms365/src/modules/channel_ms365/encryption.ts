import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'channel_ms365:ms365_contact_import',
    fields: [{ field: 'request_items' }],
  },
]

export default defaultEncryptionMaps
