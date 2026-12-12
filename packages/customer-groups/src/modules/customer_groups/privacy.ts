import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customer_groups.memberships',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id'],
      tables: ['customer_group_memberships'],
      handler: 'customerGroupsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    customer_groups: {
      reason: 'Customer group catalog configuration; no personal data.',
    },
    customer_group_terms: {
      reason: 'Commercial group terms configuration; no personal data.',
    },
  },
}

export default privacy
