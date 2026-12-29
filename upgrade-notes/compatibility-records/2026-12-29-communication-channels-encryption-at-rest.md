---
kind: compatibility-record
---

## Communication channels at-rest encryption and index exclusion (2026-12-29)

Security fix for [#11166](https://github.com/open-mercato/open-mercato/issues/11166) covering `communication_channels` secondary email copies (`message_channel_links.channel_payload`, `external_conversations.subject`, `external_messages.sender_display_name`, `external_messages.sender_identifier`) and derived index exclusion.

| Surface | Change | Classification |
| --- | --- | --- |
| Database schema (`external_messages`) (§8) | Adds nullable `sender_identifier_hash` (`text null`) and tenant-scoped partial index `external_messages_tenant_sender_identifier_hash_idx` (`WHERE sender_identifier_hash IS NOT NULL`). Forward-only migration backfills `encryption_maps` for existing active scopes. | Additive |
| Stored column representation (`message_channel_links.channel_payload`, `external_conversations.subject`, `external_messages.sender_display_name`, `external_messages.sender_identifier`) (§8) | For scopes with `TENANT_DATA_ENCRYPTION` enabled, newly written (and rotated) values are stored as AES-GCM ciphertext envelopes instead of plaintext. ORM callers using `findWithDecryption` / `findOneWithDecryption` observe decrypted values transparently (including restored JSON objects for `channel_payload`); direct raw SQL readers observe ciphertext. `message_channel_links.channel_metadata` stays plaintext. | Security hardening |
| Derived query index & search tokens (`entity_indexes`, `entity_index_coverage`, `search_tokens`) (§8) | Adds `communication_channels:external_conversation` and `communication_channels:external_message` alongside `communication_channels:message_channel_link` in `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`, excludes all three unconditionally in `TOKEN_EXCLUDED_ENTITY_TYPES`, and purges pre-existing derived rows in migration `Migration20261229140000_communication_channels_encryption`. | Security hardening |
| Module CLI (`packages/core/src/modules/communication_channels/cli.ts`) (§12) | Adds `mercato communication_channels fill-lookup-hashes [--tenant-id <uuid>] [--organization-id <uuid>] [--dry-run]` (`databaseAccess: 'tenant-or-maintenance'`) to populate missing keyed `sender_identifier_hash` blind indexes. | Additive |
