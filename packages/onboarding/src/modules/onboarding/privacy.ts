import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'onboarding.requests',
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
