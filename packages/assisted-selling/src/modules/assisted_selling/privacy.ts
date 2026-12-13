import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    assisted_selling_store_settings: {
      reason: 'Store-level assisted-selling configuration (mode, AI agent user reference, proposal limits, and retention windows); no direct subject personal data.',
    },
  },
}

export default privacy
