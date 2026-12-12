import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Legal and content page module; owns tenant legal policy tables but no subject personal data.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    legal_documents: {
      reason: 'Tenant and instance legal policy versions; no data-subject personal data',
    },
    legal_document_domains: {
      reason: 'Operator-managed public hostname-to-tenant routing bindings; no personal data',
    },
  },
}

export default privacy
