import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'notifications:retention-prune',
      name: 'Notifications operational retention prune',
      description:
        'Prunes resolved and expired notifications past their retention window on an installation-wide daily schedule.',
      tables: ['notifications'],
      envVars: ['OM_NOTIFICATIONS_NOTIFICATIONS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'notifications.user_notifications',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['notifications:retention-prune'],
        reason: 'The schedule prunes resolved and expired notifications. Preferences follow the user lifecycle.',
      },
      subjectKinds: ['auth:user', 'customer_accounts:user'],
      identifierKinds: ['user_id', 'portal_user_id'],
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
