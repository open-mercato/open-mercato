import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

/**
 * Per-entity encryption maps for the communication_channels module.
 *
 * Credential encryption for `IntegrationCredentials.credentials` is owned by
 * the `integrations` module (see packages/core/src/modules/integrations/encryption.ts).
 *
 * `ChannelIngestDeadLetter.raw_body` holds truncated MIME bodies of
 * permanently-failed inbound messages. MIME bodies routinely contain PII
 * (sender/recipient addresses, quoted prior emails, attachments), so the
 * column is encrypted at rest. Reads use `findWithDecryption` per the
 * `packages/core/AGENTS.md` Encryption section.
 *
 * Hub secondary email/message copies encrypted at rest (#11166):
 *   - `message_channel_links.channel_payload` (json): inbound subject, from/to/cc/bcc,
 *     HTML and text body, outbound body, and provider-native payloads. The subscriber
 *     restores decrypted JSON objects on load (`findWithDecryption` / `findOneWithDecryption`).
 *   - `external_conversations.subject`: conversation subject line.
 *   - `external_messages.sender_display_name` and `sender_identifier`: sender PII, with a
 *     keyed-only blind index in `sender_identifier_hash` (`requireKeyedHash: true`) backed
 *     by the tenant-scoped partial index `external_messages_tenant_sender_identifier_hash_idx`.
 *     Privacy lookup matches via `lookupHashCandidates(value)` + decrypted verification and
 *     an exhaustive null-hash fallback scan. Use `mercato communication_channels fill-lookup-hashes`
 *     to populate missing hashes on already-sealed rows.
 *   - `message_channel_links.channel_metadata` intentionally stays plaintext: the thread
 *     matcher and Sent-folder dedup query `channel_metadata->>'messageId'` by value, and an
 *     encrypted column is not queryable by value.
 *
 * `SystemEmailDelivery` content columns hold queued system emails, whose rendered bodies carry
 * one-time links (password reset, invitations); they are encrypted for the retry window and purged
 * once delivery succeeds or gives up.
 *
 * See `.ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md`
 * (§ 3 Encryption posture).
 */
export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'communication_channels:channel_ingest_dead_letter',
    fields: [{ field: 'raw_body' }],
  },
  {
    entityId: 'communication_channels:system_email_delivery',
    fields: [
      { field: 'recipient' },
      { field: 'subject' },
      { field: 'html_body' },
      { field: 'text_body' },
      { field: 'attachments' },
      { field: 'reply_to' },
    ],
  },
  {
    entityId: 'communication_channels:message_channel_link',
    fields: [{ field: 'channel_payload' }],
  },
  {
    entityId: 'communication_channels:external_conversation',
    fields: [{ field: 'subject' }],
  },
  {
    entityId: 'communication_channels:external_message',
    fields: [
      { field: 'sender_display_name' },
      { field: 'sender_identifier', hashField: 'sender_identifier_hash', requireKeyedHash: true },
    ],
  },
]

export default defaultEncryptionMaps
