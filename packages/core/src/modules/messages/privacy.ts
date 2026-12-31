import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'messages.messages',
<<<<<<< HEAD
=======
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['messages:retention-prune'],
        reason: 'Message records and recipient delivery claims follow the controller lifecycle. Expired message access tokens are pruned on schedule.',
      },
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user'],
      identifierKinds: ['user_id', 'person_id', 'portal_user_id', 'email'],
      tables: [
        'messages',
        'message_recipients',
        'message_objects',
        'message_confirmations',
        'message_access_tokens',
      ],
      handler: 'messagesPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    message_external_email_windows: {
      reason: 'Operational external email rate-limit counters per window; no message content or personal identifiers.',
    },
    message_external_recipient_days: {
      reason: 'Operational daily distinct-recipient budget hashes; age-bounded rate-limit counters with no personal content.',
    },
  },
}

export default privacy
