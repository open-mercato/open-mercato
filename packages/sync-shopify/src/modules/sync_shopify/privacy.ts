import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Shopify catalog/commerce sync adapter; owns no database tables (sync state is owned by data_sync).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
