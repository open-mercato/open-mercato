import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Enterprise tenant boundary enforcement middleware; owns no database tables or subject personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
