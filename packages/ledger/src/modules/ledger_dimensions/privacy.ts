import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    journal_entry_line_dimensions: {
      reason: 'Analytical dimension tag associations (dimension type and target UUIDs only) on general-ledger journal entry lines; no personal data.',
    },
  },
}

export default privacy
