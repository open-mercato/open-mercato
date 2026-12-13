import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customer_accounts.users',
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
