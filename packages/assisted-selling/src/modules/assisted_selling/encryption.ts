import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'assisted_selling:assisted_selling_message',
    fields: [{ field: 'body' }],
  },
  {
    entityId: 'assisted_selling:assisted_selling_participant',
    fields: [{ field: 'displayName' }],
  },
  {
    entityId: 'assisted_selling:assisted_selling_proposal',
    fields: [{ field: 'rejectionReason' }],
  },
]

export default defaultEncryptionMaps
