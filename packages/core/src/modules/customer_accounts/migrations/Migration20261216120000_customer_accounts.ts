import { Migration } from '@mikro-orm/migrations';

export class Migration20261216120000_customer_accounts extends Migration {

  override name = 'Migration20261216120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "domain_mappings" add "deleted_at" timestamptz null, add "reserved_until" timestamptz null;`);
    this.addSql(`update "domain_mappings"
      set "status" = 'pending', "verified_at" = null, "last_dns_check_at" = null,
          "dns_failure_reason" = null, "tls_failure_reason" = null, "tls_retry_count" = 0, "updated_at" = now(),
          "reserved_until" = now() + interval '7 days'
      where "status" in ('verified', 'tls_failed', 'active');`);
  }

  override down(): void | Promise<void> {
    this.addSql(`delete from "domain_mappings" where "deleted_at" is not null;`);
    this.addSql(`alter table "domain_mappings" drop column "deleted_at", drop column "reserved_until";`);
  }

}
