import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'auth.users',
      subjectKinds: ['auth:user'],
      tables: [
        'users',
        'user_acls',
        'user_roles',
        'sessions',
        'password_resets',
        'user_sidebar_preferences',
        'sidebar_variants',
        'user_consents',
        'consent_events',
        'consent_subjects',
      ],
      handler: 'authPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'root',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['email', 'user_id'],
    },
  ],
  exemptTables: {
    roles: { reason: 'Role configuration; no personal data' },
    role_acls: { reason: 'Role ACL configuration; no personal data' },
    role_sidebar_preferences: { reason: 'Role sidebar configuration; no personal data' },
    app_initializations: { reason: 'Bootstrap sentinel; no personal data' },
  },
}

export default privacy
