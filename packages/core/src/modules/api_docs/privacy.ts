import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * OpenAPI documentation viewer module; owns no database tables or subject personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
