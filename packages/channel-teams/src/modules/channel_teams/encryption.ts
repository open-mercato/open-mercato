import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'channel_teams:teams_user_link',
    fields: [{ field: 'display_name' }],
  },
]

export default defaultEncryptionMaps
