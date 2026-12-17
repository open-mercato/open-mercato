import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'perspectives.user_perspectives',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Saved views follow the user account and can be removed when no longer needed.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['perspectives'],
      handler: 'perspectivesPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    role_perspectives: { reason: 'Role-scoped table perspective configuration; no personal data' },
  },
}

export default privacy
