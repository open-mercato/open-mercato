import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Polish GUS REGON company registry lookup adapter; owns no database tables or natural-person personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
