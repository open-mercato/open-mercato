import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'customer_accounts:cleanup-sessions',
      queue: 'customer-accounts-cleanup-sessions',
      name: 'Customer portal expired sessions cleanup',
      description: 'Prunes expired and revoked customer_user_sessions rows past the retention window.',
      tables: ['customer_user_sessions'],
      envVars: ['OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_SESSIONS_RETENTION_DAYS'],
    },
    {
      key: 'customer_accounts:cleanup-tokens',
      queue: 'customer-accounts-cleanup-tokens',
      name: 'Customer portal expired tokens cleanup',
      description:
        'Retires expired pending signups and prunes settled or expired customer_user_email_verifications, customer_user_password_resets, and customer_user_invitations rows past the retention window.',
      tables: [
        'customer_users',
        'customer_user_email_verifications',
        'customer_user_password_resets',
        'customer_user_invitations',
      ],
      envVars: [
        'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_DAYS',
        'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_PASSWORD_RESETS_RETENTION_DAYS',
        'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_INVITATIONS_RETENTION_DAYS',
      ],
    },
  ],
  dataClasses: [
    {
      id: 'customer_accounts.users',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['customer_accounts:cleanup-sessions', 'customer_accounts:cleanup-tokens'],
        reason: 'Customer accounts follow the controller lifecycle. Expired sessions, tokens, and pending signups are pruned on schedule.',
      },
      subjectKinds: ['customer_accounts:user'],
      tables: [
        'customer_users',
        'customer_user_sessions',
        'customer_user_email_verifications',
        'customer_user_password_resets',
        'customer_user_invitations',
        'customer_user_roles',
        'customer_user_acls',
      ],
      handler: 'customerAccountsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'root',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['email', 'portal_user_id'],
    },
  ],
  exemptTables: {
    customer_roles: { reason: 'Portal role configuration; no personal data' },
    customer_role_acls: { reason: 'Portal role ACL configuration; no personal data' },
    domain_mappings: { reason: 'Portal domain configuration; no personal data' },
  },
}

export default privacy
