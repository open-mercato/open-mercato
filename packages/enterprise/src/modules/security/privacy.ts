import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'security.mfa',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'MFA enrollment follows account security needs. The controller manages factor removal and retained MFA records.',
      },
      subjectKinds: ['auth:user', 'customer_accounts:user'],
      tables: [
        'user_mfa_methods',
        'mfa_recovery_codes',
        'mfa_challenges',
        'mfa_verification_states',
        'sudo_sessions',
        'security_sign_in_attempts',
        'security_known_devices',
        'security_sign_in_mfa_receipts',
        'security_sign_in_notification_intents',
      ],
      handler: 'securityPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id', 'portal_user_id'],
    },
  ],
  exemptTables: {
    mfa_enforcement_policies: {
      reason: 'Tenant/organization MFA enforcement configuration; enforced_by is a staff actor reference only with no subject personal data.',
    },
    sudo_challenge_configs: {
      reason: 'Step-up authentication route configuration; configured_by is a staff actor reference only with no subject personal data.',
    },
  },
}

export default privacy
