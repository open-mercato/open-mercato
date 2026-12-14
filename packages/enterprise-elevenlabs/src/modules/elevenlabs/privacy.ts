import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    elevenlabs_agent_bindings: {
      reason: 'Configuration binding an ElevenLabs agent to an Open Mercato agent (ids, tool allow-list, limits, encrypted agent config mirror); no personal data.',
    },
    elevenlabs_conversations: {
      reason: 'Voice conversation ledger holding only ids (subject, invitee user, agent run) and an encrypted context; no row is written until the conversation runtime ships, which adds its erasure handler.',
    },
    elevenlabs_webhook_receipts: {
      reason: 'Idempotency ledger of post-call webhook deliveries (remote conversation id, event type, timestamps); no personal data.',
    },
  },
}

export default privacy
