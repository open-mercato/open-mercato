import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    branding_profiles: {
      reason: 'Tenant-wide product identity and display preferences with no data-subject association',
    },
    branding_logo_assets: {
      reason: 'Tenant logo artwork and image metadata without a data-subject association',
    },
  },
}

export default privacy
