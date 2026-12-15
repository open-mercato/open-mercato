import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'calendar_sync:calendar_external_event',
    fields: [
      { field: 'title' },
      { field: 'description' },
      { field: 'location' },
      { field: 'meeting_url' },
      { field: 'organizer_email' },
      { field: 'meeting_details' },
      { field: 'attendees' },
    ],
  },
]

export default defaultEncryptionMaps
