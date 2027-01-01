import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

// Freeze the rules at migration time. Existing tenant overrides are preserved.
// Coordinate values move separately, with the tenant's encryption service.
export class Migration20261226160500_staff_personal_data_encryption extends Migration {
  override up(): void {
    this.addSql('alter table "staff_team_member_addresses" add column if not exists "coordinates" jsonb null;')
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_team_member_address',
      fields: [
        { field: 'name' },
        { field: 'purpose' },
        { field: 'company_name' },
        { field: 'address_line1' },
        { field: 'address_line2' },
        { field: 'city' },
        { field: 'region' },
        { field: 'postal_code' },
        { field: 'country' },
        { field: 'building_number' },
        { field: 'flat_number' },
        { field: 'coordinates' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_team_member_comment',
      fields: [
        { field: 'body' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_team_member_activity',
      fields: [
        { field: 'subject' },
        { field: 'body' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_team_member_job_history',
      fields: [
        { field: 'name' },
        { field: 'company_name' },
        { field: 'description' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_time_task',
      fields: [
        { field: 'title' },
        { field: 'description' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_time_task_comment',
      fields: [
        { field: 'body' },
        { field: 'author_display_snapshot' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_time_project',
      fields: [
        { field: 'customer_snapshot' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_time_report',
      fields: [
        { field: 'customer_snapshot' },
      ],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'staff:staff_support_ticket',
      fields: [
        { field: 'customer_request_snapshot' },
        { field: 'customer_snapshot' },
      ],
    }))
  }

  override down(): void {
    // Removing maps or the coordinates column would strand already sealed data.
  }
}
