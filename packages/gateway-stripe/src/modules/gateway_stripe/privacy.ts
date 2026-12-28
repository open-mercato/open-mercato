import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Stripe payment gateway provider adapter; owns no database tables (transaction rows are owned by payment_gateways).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
