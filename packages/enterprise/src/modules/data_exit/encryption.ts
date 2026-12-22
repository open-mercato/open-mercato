import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'data_exit:data_exit_run',
    fields: [
      { field: 'subject_request' },
      { field: 'archive_password' },
      { field: 'ticket_ref' },
      { field: 'erasure_report' },
    ],
  },
]

export default defaultEncryptionMaps
