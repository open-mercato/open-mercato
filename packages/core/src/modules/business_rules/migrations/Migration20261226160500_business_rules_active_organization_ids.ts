import { Migration } from '@mikro-orm/migrations'

export class Migration20261226160500_business_rules_active_organization_ids extends Migration {
  override up(): void {
    this.addSql('alter table "business_rules" drop constraint "business_rules_rule_id_tenant_id_unique";')
    this.addSql('create unique index "business_rules_rule_id_tenant_id_unique" on "business_rules" ("tenant_id", "organization_id", "rule_id") where "deleted_at" is null;')
    this.addSql('alter table "rule_sets" drop constraint "rule_sets_set_id_tenant_id_unique";')
    this.addSql('create unique index "rule_sets_set_id_tenant_id_unique" on "rule_sets" ("tenant_id", "organization_id", "set_id") where "deleted_at" is null;')
  }

  override down(): void {
    this.addSql('drop index "rule_sets_set_id_tenant_id_unique";')
    this.addSql('alter table "rule_sets" add constraint "rule_sets_set_id_tenant_id_unique" unique ("set_id", "tenant_id");')
    this.addSql('drop index "business_rules_rule_id_tenant_id_unique";')
    this.addSql('alter table "business_rules" add constraint "business_rules_rule_id_tenant_id_unique" unique ("rule_id", "tenant_id");')
  }
}
