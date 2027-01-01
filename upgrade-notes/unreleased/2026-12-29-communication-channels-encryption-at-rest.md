---
issue: 11166
pr: 14770
---

## Encrypt `communication_channels` secondary email copies at rest (#11166)

Database migration `Migration20261229140000_communication_channels_encryption` adds `external_messages.sender_identifier_hash` (with partial index `external_messages_tenant_sender_identifier_hash_idx`), backfills `encryption_maps` for existing active encryption scopes, and purges historical `entity_indexes`, `entity_index_coverage`, and `search_tokens` rows for `communication_channels:message_channel_link`, `communication_channels:external_conversation`, and `communication_channels:external_message` (which are now excluded from both the query index by default and `search_tokens` unconditionally).

### What is encrypted

- `message_channel_links.channel_payload` (JSON payload decrypted back to an object on load via `findWithDecryption` / `findOneWithDecryption`)
- `external_conversations.subject`
- `external_messages.sender_display_name` and `external_messages.sender_identifier` (with keyed-only blind index `sender_identifier_hash`, `requireKeyedHash: true`)
- `message_channel_links.channel_metadata` intentionally remains plaintext because thread matching and Sent-folder deduplication query `channel_metadata->>'messageId'` by value.

### Operator upgrade sequence (tenants with `TENANT_DATA_ENCRYPTION` enabled)

1. Configure a stable `LOOKUP_HASH_PEPPER` secret (or ensure `TENANT_DATA_ENCRYPTION_KEY` / `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` is configured) before running migrations or ingesting mail. Without a pepper, `sender_identifier_hash` is intentionally left `NULL` (`requireKeyedHash: true`) and GDPR lookups fall back to a full decrypt-and-compare scan. During pepper rotation, retain the previous secret in `LOOKUP_HASH_OLD_PEPPER` until lookup hashes have been rewritten.
2. Back up the database and tenant encryption keys, then apply migrations before starting application/worker processes:
   ```bash
   yarn db:migrate
   ```
   The migration is forward-only, backfills `encryption_maps` for active scopes, and removes pre-existing `entity_indexes`, `entity_index_coverage`, and `search_tokens` (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`) rows for the three entities.
3. Encrypt pre-existing plaintext rows for each tenant with encryption enabled (preview first with `--dry-run`; leave old-key settings unset):
   ```bash
   yarn mercato entities rotate-encryption-key --tenant <tenant-id> --dry-run
   yarn mercato entities rotate-encryption-key --tenant <tenant-id>
   ```
4. Backfill `external_messages.sender_identifier_hash` on pre-existing or newly sealed rows (preview first with `--dry-run`):
   ```bash
   yarn mercato communication_channels fill-lookup-hashes --dry-run
   yarn mercato communication_channels fill-lookup-hashes
   ```
   Optional scope flags: `--tenant <uuid>` and `--org <uuid>` (aliases: `--tenantId`, `--tenant_id`, `--organization`, `--organizationId`, `--organization_id`).

### Notes for custom code and queries

- Custom extensions or reporting queries that read `message_channel_links.channel_payload`, `external_conversations.subject`, `external_messages.sender_display_name`, or `external_messages.sender_identifier` via raw SQL will observe AES-GCM ciphertext strings (`<iv>:<ct>:<tag>:v1`) when tenant encryption is enabled. Route reads through `findWithDecryption` / `findOneWithDecryption`.
- `communication_channels:external_conversation`, `communication_channels:external_message`, and `communication_channels:message_channel_link` are excluded from `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` and unconditionally excluded from `search_tokens` (`TOKEN_EXCLUDED_ENTITY_TYPES`).
