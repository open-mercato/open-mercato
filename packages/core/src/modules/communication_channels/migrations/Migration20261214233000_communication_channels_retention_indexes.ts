import { Migration } from '@mikro-orm/migrations'

export const COMMUNICATION_CHANNELS_RETENTION_INDEXES = [
  {
    name: 'channel_ingest_dead_letters_created_at_idx',
    createSql:
      'create index concurrently "channel_ingest_dead_letters_created_at_idx" on "channel_ingest_dead_letters" ("created_at");',
  },
  {
    name: 'message_channel_links_payload_retention_created_at_idx',
    createSql:
      'create index concurrently "message_channel_links_payload_retention_created_at_idx" on "message_channel_links" ("created_at") where "channel_payload" is not null and ("direction" = \'inbound\' or ("direction" = \'outbound\' and "delivery_status" not in (\'pending\', \'queued\')));',
  },
] as const

// Operational retention prunes old channel_ingest_dead_letters rows and clears
// channel_payload on aged inbound or settled outbound message_channel_links rows
// installation-wide by created_at. Built CONCURRENTLY so live messaging traffic is
// not blocked (isTransactional() => false); drop first so retrying a failed
// concurrent build removes any INVALID index stub left by PostgreSQL.
export class Migration20261214233000_communication_channels_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of COMMUNICATION_CHANNELS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...COMMUNICATION_CHANNELS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
