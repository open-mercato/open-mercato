import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    feature_toggle_overrides: {
      reason: 'Tenant-level feature flag override values; configuration only, no personal data.',
    },
    feature_toggles: {
      reason: 'Global feature flag definitions and default values; configuration only, no personal data.',
    },
  },
}

export default privacy
