import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'onboarding:retention-prune',
      name: 'Onboarding requests retention prune',
      description:
        'Prunes expired pending and expired onboarding requests on an installation-wide daily schedule.',
      tables: ['onboarding_requests'],
      envVars: ['OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS'],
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
    {
      id: 'onboarding.existing_account_notices',
      retentionPolicy: { mode: 'controller_managed', reason: 'The controller manages existing-account notices independently of onboarding request expiry.' },
      subjectKinds: ['auth:user'],
      identifierKinds: ['email'],
      tables: ['onboarding_existing_account_notices'],
      handler: 'onboardingPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase'],
    },
  ],
}

export default privacy
