import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'elevenlabs.conversations',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller sets voice call record periods according to the purpose of the call and applicable obligations.',
      },
      subjectKinds: ['customers:person', 'auth:user'],
      identifierKinds: ['person_id', 'user_id'],
      tables: ['elevenlabs_conversations'],
      handler: 'elevenLabsConversationsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 70,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    elevenlabs_agent_bindings: {
      reason: 'Configuration binding an ElevenLabs agent to an Open Mercato agent (ids, tool allow-list, limits, encrypted agent config mirror); no personal data.',
    },
    elevenlabs_webhook_route_keys: {
      reason: 'Registry of post-call webhook route keys (HMAC-derived URL keys) with the registering tenant scope; no personal data.',
    },
    elevenlabs_webhook_receipts: {
      reason: 'Idempotency ledger of post-call webhook deliveries (remote conversation id, event type, timestamps); no personal data.',
    },
  },
}

export default privacy
