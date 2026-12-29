import { Migration } from '@mikro-orm/migrations'

export const INBOX_OPS_RETENTION_INDEXES = [
  {
    name: 'inbox_emails_retention_clear_updated_at_idx',
    createSql:
      'create index concurrently "inbox_emails_retention_clear_updated_at_idx" on "inbox_emails" ("updated_at") where "status" in (\'processed\', \'failed\') and ("raw_text" is not null or "raw_html" is not null or "cleaned_text" is not null or "thread_messages" is not null);',
  },
] as const

// Operational retention clears raw_text, raw_html, cleaned_text, and thread_messages on
// processed or failed inbox_emails past the retention window while preserving live
// received/processing/needs_review rows and emails with open proposals. The partial index
// leads with updated_at and automatically drops rows once all four content columns are
// cleared to null. Built CONCURRENTLY so inbound email ingestion is not blocked
// (isTransactional() => false); drop first so retrying a failed concurrent build removes
// any INVALID index stub left by PostgreSQL.
export class Migration20261214234500_inbox_ops_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of INBOX_OPS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...INBOX_OPS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
