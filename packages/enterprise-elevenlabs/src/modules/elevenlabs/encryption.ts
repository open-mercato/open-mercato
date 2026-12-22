import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { ELEVENLABS_ENTITY_IDS } from './lib/constants'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: ELEVENLABS_ENTITY_IDS.binding,
    fields: [{ field: 'config_snapshot' }],
  },
  {
    entityId: ELEVENLABS_ENTITY_IDS.conversation,
    fields: [{ field: 'context' }, { field: 'last_error' }],
  },
]

export default defaultEncryptionMaps
