import { Migration } from '@mikro-orm/migrations'

/**
 * Record-page embeds (spec 6 of the reports roadmap): placement, size,
 * collapsed default, visibility rules, and a scope + spot index for the
 * batched render endpoint. Existing embeds become `after-header`, expanded.
 */
export class Migration20261207120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_embeds" add column if not exists "placement" text not null default 'after-header', add column if not exists "size" text not null default 'normal', add column if not exists "collapsed" boolean not null default false, add column if not exists "visibility_json" jsonb null;`)
    this.addSql(`create index if not exists "reports_embeds_scope_spot_idx" on "reports_embeds" ("tenant_id","organization_id","host_spot_id") where "deleted_at" is null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "reports_embeds_scope_spot_idx";`)
    this.addSql(`alter table "reports_embeds" drop column if exists "placement", drop column if exists "size", drop column if exists "collapsed", drop column if exists "visibility_json";`)
  }
}
