import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    dictionaries: {
      reason: 'Tenant reference dictionary metadata and configuration; no personal data.',
    },
    dictionary_entries: {
      reason: 'Reference dictionary entries, labels, and display configuration; no personal data.',
    },
  },
}

export default privacy
