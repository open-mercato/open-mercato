import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Akeneo catalog sync adapter; owns no database tables (sync state is owned by data_sync).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
