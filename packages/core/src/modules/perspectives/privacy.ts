import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'perspectives.user_perspectives',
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
