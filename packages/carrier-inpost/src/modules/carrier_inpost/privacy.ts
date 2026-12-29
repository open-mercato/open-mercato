import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * InPost shipping carrier adapter; owns no database tables (shipment records are owned by shipping_carriers).
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
