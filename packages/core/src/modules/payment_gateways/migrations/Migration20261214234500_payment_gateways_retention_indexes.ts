import { Migration } from '@mikro-orm/migrations'

export const PAYMENT_GATEWAYS_RETENTION_INDEXES = [
  {
    name: 'gateway_transactions_retention_clear_updated_at_idx',
    createSql:
      'create index concurrently "gateway_transactions_retention_clear_updated_at_idx" on "gateway_transactions" ("updated_at") where "unified_status" in (\'failed\', \'cancelled\', \'expired\') and ("gateway_metadata" is not null or "client_secret" is not null or "redirect_url" is not null);',
  },
] as const

// Operational retention clears provider session payloads (gateway_metadata,
// client_secret, redirect_url) on failed, cancelled, and expired gateway
// transactions installation-wide by updated_at while preserving live/reconciled
// transactions and keeping cleared rows out of the partial index. Built
// CONCURRENTLY so live payment traffic is not blocked (isTransactional() => false);
// drop first so retrying a failed concurrent build removes any INVALID index stub
// left by PostgreSQL.
export class Migration20261214234500_payment_gateways_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of PAYMENT_GATEWAYS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...PAYMENT_GATEWAYS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
