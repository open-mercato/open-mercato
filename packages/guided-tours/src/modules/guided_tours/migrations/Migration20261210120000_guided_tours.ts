import { Migration } from '@mikro-orm/migrations'

export class Migration20261210120000_guided_tours extends Migration {
  override name = 'Migration20261210120000'

  override up(): void {
    this.addSql('create table "guided_tour_states" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "user_id" uuid not null, "tour_id" text not null, "tour_version" int not null, "status" text not null, "step_key" text null, "started_at" timestamptz null, "completed_at" timestamptz null, "dismissed_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));')
    this.addSql('create unique index "guided_tour_states_scope_user_tour_uq" on "guided_tour_states" ("tenant_id", "organization_id", "user_id", "tour_id") where deleted_at is null;')
  }

  override down(): void {
    this.addSql('drop table if exists "guided_tour_states" cascade;')
  }
}
