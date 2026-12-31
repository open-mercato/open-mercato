import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'communication_channels.conversations',
      subjectKinds: ['auth:user', 'customers:person'],
      identifierKinds: ['user_id', 'person_id', 'email', 'phone'],
      tables: [
        'communication_channels',
        'external_conversations',
        'external_messages',
        'message_channel_links',
        'message_reactions',
      ],
      handler: 'communicationChannelsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    channel_ingest_dead_letters: {
      reason: 'Operational ingest failure queue bounded by age retention; no stable subject link.',
    },
    channel_thread_mappings: {
      reason: 'Opaque provider thread-to-message-thread routing IDs; no personal content.',
    },
    channel_thread_tokens: {
      reason: 'Opaque HMAC thread-correlation tokens; no personal data.',
    },
    communication_channel_folder_cursors: {
      reason: 'Incremental polling cursors per mailbox folder; operational sync state only.',
    },
    system_email_deliveries: {
      reason: 'Short-lived transactional email queue. Delivery claims, retry times and content are cleared on success or final failure.',
    },
  },
}

export default privacy
