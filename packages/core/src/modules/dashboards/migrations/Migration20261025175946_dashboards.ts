import { Migration } from '@mikro-orm/migrations';

export class Migration20261025175946_dashboards extends Migration {

  override name = 'Migration20261025175946';

  override up(): void | Promise<void> {
    this.addSql(`create table "dashboard_attention_states" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid null, "organization_id" uuid null, "user_id" uuid not null, "rule_id" text not null, "state" text not null, "snoozed_until" timestamptz null, "count_at_state" int not null default 0, "created_at" timestamptz not null, "updated_at" timestamptz null, primary key ("id"));`);
    this.addSql(`alter table "dashboard_attention_states" add constraint "dashboard_attention_states_user_id_rule_id_tenant_0bfe8_unique" unique ("user_id", "rule_id", "tenant_id", "organization_id");`);
  }

}
