import { Migration } from '@mikro-orm/migrations'

// Backfill the phone_calls:phone_call_transcript_version encryption map for every pre-existing
// (tenant, org) scope that already has active encryption maps. Mirrors Migration20260822120000
// so encrypted tenants never persist call transcripts in plaintext after upgrading without
// manually running the optional upgrade action.
export class Migration20261215090000_phone_call_transcript_encryption_map extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      insert into "encryption_maps" ("id", "entity_id", "tenant_id", "organization_id", "fields_json", "is_active", "created_at", "updated_at")
      select gen_random_uuid(), 'phone_calls:phone_call_transcript_version', src."tenant_id", src."organization_id", '[{"field":"segments"},{"field":"text"},{"field":"metadata"}]'::jsonb, true, now(), now()
      from (
        select distinct "tenant_id", "organization_id"
        from "encryption_maps"
        where "is_active" = true and "deleted_at" is null
      ) src
      where not exists (
        select 1 from "encryption_maps" existing
        where existing."entity_id" = 'phone_calls:phone_call_transcript_version'
          and existing."tenant_id" is not distinct from src."tenant_id"
          and existing."organization_id" is not distinct from src."organization_id"
          and existing."deleted_at" is null
      );
    `)
  }

  override async down(): Promise<void> {
    this.addSql(
      `delete from "encryption_maps" where "entity_id" = 'phone_calls:phone_call_transcript_version';`,
    )
  }
}
