import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Mailkube email channel adapter; owns no database tables (channel and message rows are owned by communication_channels/messages).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
