import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'auth:retention-prune',
      name: 'Auth credential retention prune',
      description:
        'Prunes expired or revoked sessions, used/expired/deleted password resets, used or expired login tokens, and used or expired email change requests on an installation-wide daily schedule.',
      tables: ['sessions', 'password_resets', 'login_tokens', 'email_change_requests'],
      envVars: [
        'OM_AUTH_SESSIONS_RETENTION_DAYS',
        'OM_AUTH_PASSWORD_RESETS_RETENTION_DAYS',
        'OM_AUTH_LOGIN_TOKENS_RETENTION_DAYS',
        'OM_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS',
      ],
    },
  ],
  tenantPurge: {
    app_initializations: {
      kind: 'global',
      reason: 'Instance bootstrap initialization marker.',
    },
  },
  dataClasses: [
    {
      id: 'auth.users',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['auth:retention-prune'],
        reason: 'Account identity and access records follow the controller lifecycle. Expired sessions, password resets, login tokens, and email change requests are pruned on schedule.',
      },
      subjectKinds: ['auth:user'],
      tables: [
        'users',
        'user_acls',
        'user_roles',
        'sessions',
        'password_resets',
        'login_tokens',
        'email_change_requests',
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
