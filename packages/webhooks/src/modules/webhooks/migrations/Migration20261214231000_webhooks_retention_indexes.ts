import { Migration } from '@mikro-orm/migrations'

export const WEBHOOKS_RETENTION_INDEXES = [
  {
    name: 'webhook_deliveries_terminal_updated_at_idx',
    createSql:
      'create index concurrently "webhook_deliveries_terminal_updated_at_idx" on "webhook_deliveries" ("updated_at") where "status" in (\'delivered\', \'failed\', \'expired\');',
  },
  {
    name: 'webhook_ingestions_terminal_updated_at_idx',
    createSql:
      'create index concurrently "webhook_ingestions_terminal_updated_at_idx" on "webhook_ingestions" ("updated_at") where "status" in (\'processed\', \'failed\', \'duplicate\');',
  },
] as const

// Operational retention prunes terminal webhook deliveries and inbound webhook
// ingestions installation-wide by updated_at while preserving live pending/sending
// and received/processing rows. Built CONCURRENTLY so live webhook traffic is not
// blocked (isTransactional() => false); drop first so retrying a failed concurrent
// build removes any INVALID index stub left by PostgreSQL.
export class Migration20261214231000_webhooks_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of WEBHOOKS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...WEBHOOKS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
