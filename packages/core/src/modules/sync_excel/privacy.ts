import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    sync_excel_uploads: {
      reason: 'Operational spreadsheet import staging metadata (headers, sample rows, and attachment reference), age-bounded under operational retention; no direct subject record store.',
    },
  },
}

export default privacy
