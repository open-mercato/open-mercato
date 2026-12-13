import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'phone_calls.calls',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id', 'phone', 'email'],
      tables: [
        'phone_calls',
        'phone_call_participants',
      ],
      handler: 'phoneCallsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
}

export default privacy
