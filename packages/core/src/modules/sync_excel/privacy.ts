import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'sync_excel:retention-prune',
      name: 'Spreadsheet sync uploads retention prune',
      description:
        'Prunes expired sync_excel uploads, including interrupted uploads linked to terminal runs, and releases their stored source files on an installation-wide daily schedule.',
      tables: ['sync_excel_uploads'],
      envVars: ['OM_SYNC_EXCEL_SYNC_EXCEL_UPLOADS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [],
  exemptTables: {
    sync_excel_uploads: {
      reason: 'Operational spreadsheet import staging metadata (headers, sample rows, and attachment reference), age-bounded under operational retention; no direct subject record store.',
    },
  },
}

export default privacy
