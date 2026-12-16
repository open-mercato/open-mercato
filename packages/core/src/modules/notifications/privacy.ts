import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'notifications.user_notifications',
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['notifications', 'notification_preferences'],
      handler: 'notificationsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    notification_types: { reason: 'Notification type catalogue; no personal data' },
    notification_type_overrides: { reason: 'Tenant-scoped notification type overrides; no personal data' },
  },
}

export default privacy
