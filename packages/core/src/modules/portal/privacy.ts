import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Customer portal shell and routing module; owns no database tables (portal user records are owned by customer_accounts).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
