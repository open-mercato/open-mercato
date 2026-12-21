import { Migration } from '@mikro-orm/migrations'

export class Migration20261203150000_wms extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `alter table "wms_receiving_lines" add column "applied_receive_idempotency_keys" jsonb null;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(
      `alter table "wms_receiving_lines" drop column if exists "applied_receive_idempotency_keys";`,
    )
  }
}
