import { Migration } from '@mikro-orm/migrations'

export const AI_ASSISTANT_RETENTION_INDEXES = [
  {
    name: 'ai_chat_conversations_deleted_at_idx',
    table: 'ai_chat_conversations',
    createSql:
      'create index concurrently "ai_chat_conversations_deleted_at_idx" on "ai_chat_conversations" ("deleted_at") where "deleted_at" is not null;',
  },
  {
    name: 'ai_chat_messages_deleted_at_idx',
    table: 'ai_chat_messages',
    createSql:
      'create index concurrently "ai_chat_messages_deleted_at_idx" on "ai_chat_messages" ("deleted_at") where "deleted_at" is not null;',
  },
  {
    name: 'ai_chat_messages_attachment_ids_gin_idx',
    table: 'ai_chat_messages',
    createSql:
      'create index concurrently "ai_chat_messages_attachment_ids_gin_idx" on "ai_chat_messages" using gin ("attachment_ids") where "attachment_ids" is not null and "attachment_ids" <> \'[]\'::jsonb;',
  },
  {
    name: 'ai_pending_actions_terminal_age_idx',
    table: 'ai_pending_actions',
    createSql:
      'create index concurrently "ai_pending_actions_terminal_age_idx" on "ai_pending_actions" ((coalesce("resolved_at", "created_at"))) where "status" in (\'confirmed\', \'cancelled\', \'expired\', \'failed\');',
  },
  {
    name: 'ai_pending_actions_attachment_ids_gin_idx',
    table: 'ai_pending_actions',
    createSql:
      'create index concurrently "ai_pending_actions_attachment_ids_gin_idx" on "ai_pending_actions" using gin ("attachment_ids") where "attachment_ids" <> \'[]\'::jsonb;',
  },
  {
    name: 'ai_moderation_flags_created_at_idx',
    table: 'ai_moderation_flags',
    createSql:
      'create index concurrently "ai_moderation_flags_created_at_idx" on "ai_moderation_flags" ("created_at");',
  },
] as const

// Operational retention prunes soft-deleted AI chat conversations and messages,
// terminal pending actions, and expired moderation flags installation-wide by
// their age anchors, and checks attachment_ids references for draft upload
// retention. Indexes are created CONCURRENTLY (isTransactional() => false) so
// live chat traffic is never blocked; dropping first clears any INVALID index
// stub left behind if a previous concurrent build was interrupted.
export class Migration20261214235000_ai_assistant_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of AI_ASSISTANT_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...AI_ASSISTANT_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
