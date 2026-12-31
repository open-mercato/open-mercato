import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'notifications.user_notifications',
<<<<<<< HEAD
=======
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['notifications:retention-prune'],
        reason: 'The schedule prunes resolved and expired notifications together with channel delivery state. Preferences follow the user lifecycle.',
      },
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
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
