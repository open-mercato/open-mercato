import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

/**
 * Encrypt hub secondary email/message copies at rest (#11166):
 * - Adds nullable `external_messages.sender_identifier_hash` and tenant-scoped partial index
 *   `external_messages_tenant_sender_identifier_hash_idx` (`WHERE sender_identifier_hash IS NOT NULL`).
 * - Backfills `encryption_maps` for existing active encryption scopes covering:
 *   - `communication_channels:message_channel_link` (`channel_payload`)
 *   - `communication_channels:external_conversation` (`subject`)
 *   - `communication_channels:external_message` (`sender_display_name`, `sender_identifier` -> `sender_identifier_hash`)
 * - Purges pre-existing `entity_indexes`, `entity_index_coverage`, and `search_tokens`
 *   (including `search_tokens_v2` / `search_tokens_legacy` when present, handling both
 *   legacy `text` and compact `smallint` `entity_type` schemas) rows for those three entity types
 *   so plaintext copies do not linger in derived index tables.
 *
 * Forward-only by design: rolling back encryption maps would silently disable encryption for
 * tenants seeded after this migration, and purged derived index rows are permanently excluded.
 */
export class Migration20261229140000_communication_channels_encryption extends Migration {
  override name = 'Migration20261229140000_communication_channels_encryption'

  override up(): void {
    this.addSql('alter table "external_messages" add column if not exists "sender_identifier_hash" text null;')
    this.addSql(
      'create index if not exists "external_messages_tenant_sender_identifier_hash_idx" on "external_messages" ("tenant_id", "sender_identifier_hash") where "sender_identifier_hash" is not null;',
    )

    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'communication_channels:message_channel_link',
        fields: [{ field: 'channel_payload' }],
      }),
    )
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'communication_channels:external_conversation',
        fields: [{ field: 'subject' }],
      }),
    )
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'communication_channels:external_message',
        fields: [
          { field: 'sender_display_name' },
          { field: 'sender_identifier', hashField: 'sender_identifier_hash' },
        ],
      }),
    )

    this.addSql(`do $$
declare
  v_entity_types constant text[] := array[
    'communication_channels:message_channel_link',
    'communication_channels:external_conversation',
    'communication_channels:external_message'
  ];
  v_table text;
  v_rel oid;
  v_col_type text;
begin
  if to_regclass('entity_indexes') is not null then
    execute 'delete from "entity_indexes" where "entity_type" = any($1)'
      using v_entity_types;
  end if;

  if to_regclass('entity_index_coverage') is not null then
    execute 'delete from "entity_index_coverage" where "entity_type" = any($1)'
      using v_entity_types;
  end if;

  foreach v_table in array array['search_tokens', 'search_tokens_v2', 'search_tokens_legacy'] loop
    v_rel := to_regclass(format('%I', v_table));
    if v_rel is null then
      continue;
    end if;

    select format_type(a.atttypid, a.atttypmod)
      into v_col_type
    from pg_attribute a
    where a.attrelid = v_rel
      and a.attname = 'entity_type'
      and not a.attisdropped;

    if v_col_type = 'text' or v_col_type like 'character varying%' then
      execute format('delete from %I where "entity_type" = any($1)', v_table)
        using v_entity_types;
    elsif v_col_type in ('smallint', 'integer', 'bigint')
      and to_regclass('search_token_entity_types') is not null then
      execute format(
        'delete from %I where "entity_type" in (select "id" from "search_token_entity_types" where "name" = any($1))',
        v_table
      ) using v_entity_types;
    end if;
  end loop;
end
$$;`)
  }

  override down(): void {
    // Forward-only migration: removing encryption maps or sender_identifier_hash would degrade
    // encryption guarantees and blind-index lookups for scopes migrated or seeded after this release.
  }
}
