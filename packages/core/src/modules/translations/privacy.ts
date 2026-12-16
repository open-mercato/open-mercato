import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    entity_translations: {
      reason: 'Multi-locale entity translation catalog keyed by entity type and ID; localized content configuration with no direct subject personal data.',
    },
  },
}

export default privacy
