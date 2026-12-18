import { Migration } from '@mikro-orm/migrations'

export class Migration20261218085900_customers extends Migration {
  override name = 'Migration20261218085900_customers'

  override up(): void {
    this.addSql(`create table if not exists "customer_email_thread_summaries" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "organization_id" uuid not null,
      "entity_id" uuid not null,
      "thread_key" text not null,
      "message_set_digest" text not null,
      "locale" text not null,
      "summary" text not null,
      "sentiment" text not null,
      "message_count" int not null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      primary key ("id"),
      constraint "customer_email_thread_summaries_sentiment_chk" check ("sentiment" in ('positive', 'neutral', 'negative'))
    );`)
    this.addSql(`create index if not exists "customer_email_thread_summaries_entity_idx"
      on "customer_email_thread_summaries" ("tenant_id", "organization_id", "entity_id");`)
    this.addSql(`do $$ begin
      if not exists (select 1 from pg_constraint where conname = 'customer_email_thread_summaries_key_uq') then
        alter table "customer_email_thread_summaries"
          add constraint "customer_email_thread_summaries_key_uq"
          unique ("tenant_id", "organization_id", "entity_id", "thread_key", "message_set_digest", "locale");
      end if;
    end $$;`)
    this.addSql(`create table if not exists "customer_email_thread_summary_epochs" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "epoch" int not null default 0,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      primary key ("id")
    );`)
    this.addSql(`do $$ begin
      if not exists (select 1 from pg_constraint where conname = 'customer_email_thread_summary_epochs_tenant_uq') then
        alter table "customer_email_thread_summary_epochs"
          add constraint "customer_email_thread_summary_epochs_tenant_uq" unique ("tenant_id");
      end if;
    end $$;`)
  }

  override down(): void {
    this.addSql(`drop table if exists "customer_email_thread_summary_epochs";`)
    this.addSql(`drop table if exists "customer_email_thread_summaries";`)
  }
}
