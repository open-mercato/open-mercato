import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    access_scope_fixture_product_suppliers: {
      reason: 'Test-only link of a catalog product id to a fictional supplier code; no personal data fields',
    },
  },
}

export default privacy
