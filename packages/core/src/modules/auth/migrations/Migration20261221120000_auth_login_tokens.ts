import { Migration } from '@mikro-orm/migrations'

export class Migration20261221120000_auth_login_tokens extends Migration {
  override up(): void {
    this.addSql(`create table if not exists "login_tokens" ("id" uuid not null default gen_random_uuid(), "user_id" uuid not null, "tenant_id" uuid not null, "organization_id" uuid null, "token" text not null, "expires_at" timestamptz not null, "used_at" timestamptz null, "session_expires_at" timestamptz null, "embedded" boolean not null default false, "redirect_path" text null, "issued_by" text null, "created_at" timestamptz not null, constraint "login_tokens_pkey" primary key ("id"));`)
    this.addSql(`do $$ begin if not exists (select 1 from pg_constraint where conname = 'login_tokens_token_unique' and conrelid = to_regclass('"login_tokens"')) then alter table "login_tokens" add constraint "login_tokens_token_unique" unique ("token"); end if; end $$;`)
    this.addSql(`create index if not exists "login_tokens_expires_at_idx" on "login_tokens" ("expires_at");`)
    this.addSql(`create index if not exists "login_tokens_tenant_id_idx" on "login_tokens" ("tenant_id");`)
    this.addSql(`create index if not exists "login_tokens_user_id_idx" on "login_tokens" ("user_id");`)
    this.addSql(`do $$ begin if not exists (select 1 from pg_constraint where conname = 'login_tokens_user_id_foreign' and conrelid = to_regclass('"login_tokens"')) then alter table "login_tokens" add constraint "login_tokens_user_id_foreign" foreign key ("user_id") references "users" ("id") on delete cascade; end if; end $$;`)
  }

  override down(): void {
    this.addSql(`drop table if exists "login_tokens" cascade;`)
  }
}
