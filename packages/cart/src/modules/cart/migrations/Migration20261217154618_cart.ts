import { Migration } from '@mikro-orm/migrations';

export class Migration20261217154618_cart extends Migration {

  override name = 'Migration20261217154618';

  override up(): void | Promise<void> {
    this.addSql(`alter table "carts" add "grand_total_gross_amount" numeric generated always as (coalesce(totals->>'grandTotalGrossAmountExact', totals->>'grandTotalGrossAmount')::numeric) stored null;`);
    this.addSql(`create index "carts_tenant_org_kind_activity_idx" on "carts" ("tenant_id", "organization_id", "kind", "last_activity_at");`);
    this.addSql(`create index "carts_tenant_status_grand_total_idx" on "carts" ("tenant_id", "status", "grand_total_gross_amount");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "carts_tenant_org_kind_activity_idx";`);
    this.addSql(`drop index "carts_tenant_status_grand_total_idx";`);
    this.addSql(`alter table "carts" drop column "grand_total_gross_amount";`);
  }

}
