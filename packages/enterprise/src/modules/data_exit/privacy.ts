import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'data_exit.requests',
      subjectKinds: ['auth:user', 'customers:person'],
      tables: ['data_exit_runs'],
      handler: 'dataExitPrivacyHandler',
      eraseMode: 'anonymize',
      identifierKinds: ['user_id'],
    },
  ],
  exemptTables: {
    data_exit_run_items: { reason: 'Per-module export progress metadata; no direct personal data' },
    data_exit_parts: { reason: 'Archive part storage metadata; no direct personal data' },
    data_exit_part_files: { reason: 'Attachment deduplication index; no direct personal data' },
  },
}

export default privacy
