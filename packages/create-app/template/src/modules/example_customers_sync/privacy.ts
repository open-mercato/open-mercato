import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    example_customer_interaction_mappings: {
      reason: 'Reference example sync correlation mapping between interaction_id and todo_id UUIDs; holds no direct personal data.',
    },
  },
}

export default privacy
