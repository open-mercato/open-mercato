import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'push_notifications:retention-prune',
      name: 'Push notification deliveries retention prune',
      description: 'Prunes terminal push notification delivery logs on an installation-wide daily schedule.',
      tables: ['push_notification_deliveries'],
      envVars: ['OM_PUSH_NOTIFICATIONS_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'push_notifications.deliveries',
      retentionPolicy: { mode: 'operational', scheduleKeys: ['push_notifications:retention-prune'] },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['push_notification_deliveries'],
      handler: 'pushNotificationsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
}

export default privacy
