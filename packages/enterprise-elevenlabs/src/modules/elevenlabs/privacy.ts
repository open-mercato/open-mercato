import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    elevenlabs_agent_bindings: {
      reason: 'Configuration binding an ElevenLabs agent to an Open Mercato agent (ids, tool allow-list, limits, encrypted agent config mirror); no personal data.',
    },
    elevenlabs_conversations: {
      reason: 'Voice conversation ledger holding ids (subject, invitee user or API key, agent run), a link-nonce hash and an encrypted context. Temporary exemption: the erasure handler ships with the post-call phase (spec Phase 4).',
    },
    elevenlabs_webhook_receipts: {
      reason: 'Idempotency ledger of post-call webhook deliveries (remote conversation id, event type, timestamps); no personal data.',
    },
  },
}

export default privacy
