import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Static legal and content page renderer; owns no database tables or subject personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
