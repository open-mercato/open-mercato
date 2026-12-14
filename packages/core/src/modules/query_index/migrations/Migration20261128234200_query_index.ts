import { Migration } from '@mikro-orm/migrations';

export class Migration20261128234200_query_index extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_entity_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_entity_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_entity' and organization_id is not null and tenant_id is not null;`);
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_person_profile_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_person_profile_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_person_profile' and organization_id is not null and tenant_id is not null;`);
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_company_profile_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_company_profile_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_company_profile' and organization_id is not null and tenant_id is not null;`);
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_entity_tenant_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_entity_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_entity' and organization_id is null and tenant_id is not null;`);
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_person_profile_tenant_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_person_profile_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_person_profile' and organization_id is null and tenant_id is not null;`);
    this.addSql(`drop index concurrently if exists "entity_indexes_customer_company_profile_tenant_doc_idx";`);
    this.addSql(`create index concurrently "entity_indexes_customer_company_profile_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_company_profile' and organization_id is null and tenant_id is not null;`);
  }

  override down(): void {
    throw new Error('[internal] Restoring the covering customer indexes can prevent valid documents from being written');
  }
}
