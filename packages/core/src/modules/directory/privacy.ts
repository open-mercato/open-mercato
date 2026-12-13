import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    organizations: {
      reason: 'Tenant organization hierarchy, display names, slugs, and branding assets; organizational directory data with no natural-person subject linkage (sole-trader names are a documented limit).',
    },
    tenants: {
      reason: 'Multi-tenant account directory metadata with no natural-person subject linkage.',
    },
  },
}

export default privacy
