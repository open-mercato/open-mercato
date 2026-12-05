import { Migration } from '@mikro-orm/migrations';

export class Migration20261205120000_integrations extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`alter table "integration_credentials" add column "credential_key" uuid null;`);
    this.addSql(`drop index "integration_credentials_user_lookup_idx";`);
    this.addSql(`create unique index "integration_credentials_user_lookup_idx" on "integration_credentials" ("integration_id", "organization_id", "tenant_id", "user_id") where "user_id" is not null and "deleted_at" is null and "credential_key" is null;`);
    this.addSql(`create unique index "integration_credentials_key_uq" on "integration_credentials" ("credential_key") where "credential_key" is not null and "deleted_at" is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "integration_credentials_key_uq";`);
    this.addSql(`drop index "integration_credentials_user_lookup_idx";`);
    this.addSql(`update "integration_credentials" set "deleted_at" = coalesce("deleted_at", now()), "credentials" = '{}' where "credential_key" is not null;`);
    this.addSql(`create unique index "integration_credentials_user_lookup_idx" on "integration_credentials" ("integration_id", "organization_id", "tenant_id", "user_id") where "user_id" is not null and "deleted_at" is null;`);
    this.addSql(`alter table "integration_credentials" drop column "credential_key";`);
  }

}
