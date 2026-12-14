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
  ],
}

export default privacy
