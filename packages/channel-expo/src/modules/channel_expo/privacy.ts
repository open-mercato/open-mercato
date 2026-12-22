import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Expo push notification adapter; owns no database tables (delivery rows are owned by push_notifications/devices).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
