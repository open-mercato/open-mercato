import { Migration } from '@mikro-orm/migrations'

export class Migration20261215121100_customers_linked_entities_gin_idx extends Migration {
  override name = 'Migration20261215121100_customers_linked_entities_gin_idx'

  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "customer_interactions_linked_entities_gin_idx";')
    this.addSql('create index concurrently "customer_interactions_linked_entities_gin_idx" on "customer_interactions" using gin ("linked_entities" jsonb_path_ops);')
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "customer_interactions_linked_entities_gin_idx";')
  }
}
