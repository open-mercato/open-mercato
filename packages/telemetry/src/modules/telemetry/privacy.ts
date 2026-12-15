import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Runtime telemetry and error-reporting adapter; owns no database tables or subject personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
