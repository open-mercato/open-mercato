import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    access_scope_grants: {
      reason: 'Authorization scope configuration (feature patterns, organization ids, restrictions) keyed by role/user/assignment id; no personal data fields',
    },
    access_scope_dimensions: {
      reason: 'Admin-defined authorization dimensions (code, label, value source, dictionary id) per tenant; no personal data fields',
    },
  },
}

export default privacy
