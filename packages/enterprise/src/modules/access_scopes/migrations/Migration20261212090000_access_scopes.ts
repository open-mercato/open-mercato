import { Migration } from '@mikro-orm/migrations';

export class Migration20261212090000_access_scopes extends Migration {

  override name = 'Migration20261212090000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "access_scope_grants" add column "role_id" uuid null;`);
    this.addSql(`do $$ begin if to_regclass('user_roles') is not null then update "access_scope_grants" as "grant" set "subject_id" = "link"."user_id", "role_id" = "link"."role_id", "updated_at" = now() from "user_roles" as "link" where "grant"."subject_kind" = 'role_assignment' and "grant"."role_id" is null and "grant"."subject_id" = "link"."id"; end if; end $$;`);
    this.addSql(`update "access_scope_grants" set "deleted_at" = now(), "updated_at" = now() where "subject_kind" = 'role_assignment' and "role_id" is null and "deleted_at" is null;`);
    this.addSql(`drop index if exists "access_scope_grants_subject_idx";`);
    this.addSql(`create index "access_scope_grants_subject_idx" on "access_scope_grants" ("tenant_id", "subject_kind", "subject_id", "role_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    // Note: the data backfill rewriting role_assignment subject_id from user_roles.id to
    // user_roles.user_id and soft-deleting unmapped rows in up() is one-way; down() rolls back DDL only.
    this.addSql(`drop index if exists "access_scope_grants_subject_idx";`);
    this.addSql(`alter table "access_scope_grants" drop column if exists "role_id";`);
    this.addSql(`create index "access_scope_grants_subject_idx" on "access_scope_grants" ("tenant_id", "subject_kind", "subject_id") where deleted_at is null;`);
  }

}
