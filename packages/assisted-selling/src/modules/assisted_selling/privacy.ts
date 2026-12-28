import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'assisted_selling.conversations',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: "Conversations close after the store's idle period and are erased after the store's conversation retention period; both are per-store settings.",
      },
      subjectKinds: ['customer_accounts:user', 'customers:person', 'auth:user'],
      identifierKinds: ['portal_user_id', 'person_id', 'user_id'],
      tables: [
        'assisted_selling_threads',
        'assisted_selling_participants',
        'assisted_selling_messages',
        'assisted_selling_proposals',
      ],
      handler: 'assistedSellingPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    assisted_selling_store_settings: {
      reason: 'Store-level assisted-selling configuration (mode, AI agent user reference, proposal limits, and retention windows); no direct subject personal data.',
    },
  },
}

export default privacy
