import { Migration } from '@mikro-orm/migrations'

export class Migration20261231090000_auth_email_change_requests extends Migration {
  override up(): void {
    this.addSql(`create table if not exists "email_change_requests" ("id" uuid not null default gen_random_uuid(), "user_id" uuid not null, "tenant_id" uuid null, "organization_id" uuid null, "new_email" text not null, "new_email_hash" text not null, "previous_email_hash" text null, "token" text not null, "expires_at" timestamptz not null, "used_at" timestamptz null, "created_at" timestamptz not null, constraint "email_change_requests_pkey" primary key ("id"));`)
    this.addSql(`do $$ begin if not exists (select 1 from pg_constraint where conname = 'email_change_requests_token_unique' and conrelid = to_regclass('"email_change_requests"')) then alter table "email_change_requests" add constraint "email_change_requests_token_unique" unique ("token"); end if; end $$;`)
    this.addSql(`create index if not exists "email_change_requests_expires_at_idx" on "email_change_requests" ("expires_at");`)
    this.addSql(`create index if not exists "email_change_requests_tenant_id_idx" on "email_change_requests" ("tenant_id");`)
    this.addSql(`create index if not exists "email_change_requests_user_id_idx" on "email_change_requests" ("user_id");`)
    this.addSql(`create index if not exists "email_change_requests_used_at_idx" on "email_change_requests" ("used_at") where "used_at" is not null;`)
    this.addSql(`do $$ begin if not exists (select 1 from pg_constraint where conname = 'email_change_requests_user_id_foreign' and conrelid = to_regclass('"email_change_requests"')) then alter table "email_change_requests" add constraint "email_change_requests_user_id_foreign" foreign key ("user_id") references "users" ("id") on delete cascade; end if; end $$;`)
  }

  override down(): void {
    this.addSql(`drop table if exists "email_change_requests" cascade;`)
  }
}
