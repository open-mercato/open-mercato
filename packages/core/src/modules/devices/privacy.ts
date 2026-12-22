import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'devices.user_devices',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Device registration follows the user account and controller removal of obsolete devices.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['user_devices'],
      handler: 'devicesPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
}

export default privacy
