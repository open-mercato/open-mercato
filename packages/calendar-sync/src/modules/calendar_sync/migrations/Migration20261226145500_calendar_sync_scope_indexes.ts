import { Migration } from '@mikro-orm/migrations'

export class Migration20261226145500_calendar_sync_scope_indexes extends Migration {
  override up(): void {
    this.addSql('create index if not exists "calendar_sync_channel_setups_scope_idx" on "calendar_sync_channel_setups" ("tenant_id", "organization_id");')
    this.addSql('create index if not exists "calendar_sync_interaction_statuses_scope_idx" on "calendar_sync_interaction_statuses" ("tenant_id", "organization_id");')
    this.addSql('create index if not exists "calendar_sync_series_identities_scope_idx" on "calendar_sync_series_identities" ("tenant_id", "organization_id");')
  }

  override down(): void {
    this.addSql('drop index if exists "calendar_sync_channel_setups_scope_idx";')
    this.addSql('drop index if exists "calendar_sync_interaction_statuses_scope_idx";')
    this.addSql('drop index if exists "calendar_sync_series_identities_scope_idx";')
  }
}
