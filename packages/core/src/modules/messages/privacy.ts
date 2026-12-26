import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'messages:retention-prune',
      name: 'Messages access token retention prune',
      description: 'Prunes expired message access tokens on an installation-wide daily schedule.',
      tables: ['message_access_tokens'],
      envVars: ['OM_MESSAGES_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS'],
    },
  ],
  tenantPurge: {
    message_access_tokens: {
      kind: 'parent_links',
      links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
    },
    message_objects: {
      kind: 'parent_links',
      links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
    },
    message_recipients: {
      kind: 'parent_links',
      links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
    },
  },
  dataClasses: [
    {
      id: 'messages.messages',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['messages:retention-prune'],
        reason: 'Message records and recipient delivery claims follow the controller lifecycle. Expired message access tokens are pruned on schedule.',
      },
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user'],
      identifierKinds: ['user_id', 'person_id', 'portal_user_id', 'email'],
      tables: [
        'messages',
        'message_recipients',
        'message_channel_inbox_states',
        'message_objects',
        'message_confirmations',
        'message_access_tokens',
        'message_external_participants',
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
