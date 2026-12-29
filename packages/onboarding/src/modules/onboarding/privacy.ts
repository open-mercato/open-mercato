import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'onboarding:retention-prune',
      name: 'Onboarding operational retention prune',
      description:
        'Prunes expired pending and expired onboarding requests and stale existing-account notice throttle rows on an installation-wide daily schedule.',
      tables: ['onboarding_requests', 'onboarding_existing_account_notices'],
      envVars: [
        'OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS',
        'OM_ONBOARDING_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS',
      ],
    },
  ],
  tenantPurge: {
    onboarding_existing_account_notices: {
      kind: 'global',
      reason: 'Instance-wide onboarding notice throttle keyed by email hash.',
    },
  },
  dataClasses: [
    {
      id: 'onboarding.requests',
      retentionPolicy: { mode: 'operational', scheduleKeys: ['onboarding:retention-prune'] },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id', 'email'],
      tables: ['onboarding_requests'],
      handler: 'onboardingPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    onboarding_existing_account_notices: {
      reason:
        'Instance-wide anti-enumeration notice throttle keyed only by email hash without tenant ownership; age-bounded under operational retention and excluded from tenant subject erasure to prevent cross-tenant account-existence disclosure.',
    },
  },
}

export default privacy
