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
    {
      id: 'phone_calls.transcripts',
      subjectKinds: ['customers:person'],
      tables: ['phone_call_transcript_versions'],
      handler: 'phoneCallsTranscriptPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['email', 'phone'],
      capabilities: ['export'],
    },
  ],
}

export default privacy
