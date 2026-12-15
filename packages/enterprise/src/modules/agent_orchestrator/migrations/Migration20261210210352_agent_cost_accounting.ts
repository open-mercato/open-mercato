import { Migration } from '@mikro-orm/migrations';

export class Migration20261210210352_agent_cost_accounting extends Migration {

  override name = 'Migration20261210210352';

  override up(): void | Promise<void> {
    this.addSql(`create table "agent_model_price_schedules" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid null, "organization_id" uuid null, "provider" varchar(64) not null, "model" varchar(256) not null, "source" varchar(20) not null, "effective_from" timestamptz not null, "currency" varchar(3) not null default 'USD', "rules" jsonb not null, "context_window" int null, "notes" text null, "content_hash" text null, "created_by" uuid null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "agent_model_price_schedules_tenant_idx" on "agent_model_price_schedules" ("tenant_id", "model");`);
    this.addSql(`create index "agent_model_price_schedules_model_idx" on "agent_model_price_schedules" ("model", "effective_from");`);

    this.addSql(`create table "agent_pricing_discrepancies" ("id" uuid not null default gen_random_uuid(), "provider" varchar(64) not null, "model" varchar(256) not null, "meter" varchar(30) not null, "primary_source" varchar(20) not null, "primary_value" varchar(40) not null, "check_source" varchar(20) not null, "check_value" varchar(40) not null, "diff_pct" real not null, "status" varchar(20) not null default 'open', "detected_at" timestamptz not null, "resolved_by" uuid null, "resolved_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "agent_pricing_discrepancies_status_idx" on "agent_pricing_discrepancies" ("status", "detected_at");`);
    this.addSql(`alter table "agent_pricing_discrepancies" add constraint "agent_pricing_discrepancies_key_uq" unique ("provider", "model", "meter", "primary_value", "check_value");`);

    this.addSql(`alter table "agent_runs" add "cost_micros" bigint null, add "pricing_version_id" varchar(300) null, add "usage_detail" jsonb null, add "cost_breakdown" jsonb null;`);

    this.addSql(`alter table "process_definitions" add "goal" text null, add "kpis" jsonb null default '[]', add "value_model" jsonb null;`);

    this.addSql(`alter table "process_instances" add "cost_micros" bigint null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "agent_runs" drop column "cost_micros", drop column "pricing_version_id", drop column "usage_detail", drop column "cost_breakdown";`);

    this.addSql(`alter table "process_definitions" drop column "goal", drop column "kpis", drop column "value_model";`);

    this.addSql(`alter table "process_instances" drop column "cost_micros";`);

    this.addSql(`drop table if exists "agent_pricing_discrepancies" cascade;`);

    this.addSql(`drop table if exists "agent_model_price_schedules" cascade;`);
  }

}
