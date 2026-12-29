import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    entity_translations: {
      reason: 'Multi-locale entity translation catalog keyed by entity type and ID; localized content configuration with no direct subject personal data.',
    },
    entity_translation_reindex_outbox: {
      reason: 'Technical transactional outbox storing entity type, entity ID, scope IDs, and event IDs for durable search-projection reindex recovery; contains no personal data.',
    },
  },
}

export default privacy
