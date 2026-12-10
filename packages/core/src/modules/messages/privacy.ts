import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'messages.external_participants',
      subjectKinds: [],
      tables: ['message_external_participants'],
      handler: 'messagesPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['email'],
    },
  ],
}

export default privacy
