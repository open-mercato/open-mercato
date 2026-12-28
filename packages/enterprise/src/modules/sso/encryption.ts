import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'sso:sso_config',
    fields: [
      { field: 'client_secret_enc' },
    ],
  },
]

export default defaultEncryptionMaps
