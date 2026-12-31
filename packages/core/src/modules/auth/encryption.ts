import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'auth:user',
    fields: [
      { field: 'email', hashField: 'email_hash' },
      { field: 'name' },
    ],
  },
  {
    entityId: 'auth:email_change_request',
    fields: [
      { field: 'new_email', hashField: 'new_email_hash' },
    ],
  },
  {
    entityId: 'auth:user_consent',
    fields: [
      { field: 'ip_address' },
      { field: 'source' },
    ],
  },
  {
    entityId: 'auth:consent_event',
    fields: [
      { field: 'ip_address' },
    ],
  },
  {
    entityId: 'auth:consent_subject',
    fields: [
      { field: 'subject_salt' },
    ],
  },
]

export default defaultEncryptionMaps
