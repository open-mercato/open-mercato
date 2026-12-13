import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Tillio telephony provider adapter; owns no database tables (call records are owned by phone_calls).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
