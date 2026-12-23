import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'privacy:privacy_request',
    fields: [
      { field: 'candidate_subject' },
      { field: 'verified_subject' },
      { field: 'controller_reference' },
      { field: 'source_ip' },
    ],
  },
  {
    entityId: 'privacy:privacy_request_action',
    fields: [
      { field: 'target_subject' },
    ],
  },
]

export default defaultEncryptionMaps
