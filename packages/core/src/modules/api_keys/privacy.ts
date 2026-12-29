import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'api_keys.session_keys',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller manages key rotation and revocation and reviews obsolete key records.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['api_keys'],
      handler: 'apiKeysPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
}

export default privacy
