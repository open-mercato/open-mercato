import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    module_configs: {
      reason: 'Tenant and organization module configuration key-value store; no personal data.',
    },
  },
}

export default privacy
