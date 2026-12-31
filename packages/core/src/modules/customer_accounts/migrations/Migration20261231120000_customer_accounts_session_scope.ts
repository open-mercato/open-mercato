import { Migration } from '@mikro-orm/migrations';

export class Migration20261231120000_customer_accounts_session_scope extends Migration {

  override name = 'Migration20261231120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_user_sessions" add column if not exists "tenant_id" uuid null, add column if not exists "organization_id" uuid null;`);
    this.addSql(`update "customer_user_sessions" as s
      set "tenant_id" = coalesce(s."tenant_id", u."tenant_id"),
          "organization_id" = coalesce(s."organization_id", u."organization_id")
      from "customer_users" as u
      where u."id" = s."user_id"
        and (s."tenant_id" is null or s."organization_id" is null);`);
    this.addSql(`create index if not exists "customer_user_sessions_tenant_org_idx" on "customer_user_sessions" ("tenant_id", "organization_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "customer_user_sessions_tenant_org_idx";`);
    this.addSql(`alter table "customer_user_sessions" drop column if exists "tenant_id", drop column if exists "organization_id";`);
  }

}
