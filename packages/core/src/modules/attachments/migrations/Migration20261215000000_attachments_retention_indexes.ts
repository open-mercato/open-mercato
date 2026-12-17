import { Migration } from '@mikro-orm/migrations'

export const ATTACHMENTS_RETENTION_INDEXES = [
  {
    name: 'attachments_ai_chat_draft_created_at_idx',
    createSql:
      `create index concurrently "attachments_ai_chat_draft_created_at_idx" on "attachments" ("created_at", "id") where "entity_id" = 'ai-chat-draft';`,
  },
] as const

// Operational retention scans unused AI chat draft uploads (`entity_id = 'ai-chat-draft'`)
// installation-wide by `created_at` (with `id` as keyset tie-breaker). Existing indexes lead
// with `record_id`, `partition_code`, or `(partition_code, storage_path)`, so add a partial
// created_at-leading index concurrently without blocking live uploads (`isTransactional() => false`).
// Drop first so retrying a failed concurrent build clears any INVALID index stub left by PostgreSQL.
export class Migration20261215000000_attachments_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of ATTACHMENTS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...ATTACHMENTS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
