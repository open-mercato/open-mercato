import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'phone_calls.transcripts',
      subjectKinds: ['customers:person'],
      tables: ['phone_call_transcript_versions'],
      handler: 'phoneCallsTranscriptPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['email', 'phone'],
    },
  ],
}

export default privacy
