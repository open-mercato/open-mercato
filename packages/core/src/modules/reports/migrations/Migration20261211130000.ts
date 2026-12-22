import { Migration } from '@mikro-orm/migrations'
import { declareQueryIndexReindex } from '@open-mercato/shared/lib/query/migration-reindex'

/**
 * Record-page embeds render in one bottom "Analytics" section (reports review
 * feedback round 2, D-8): the `after-header`, `tab` and `sidebar` placements
 * are gone, so every embed moves to `bottom` and the column default follows.
 */
export const queryIndexReindexEntityTypes = declareQueryIndexReindex(['reports:embed'])

export class Migration20261211130000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`update "reports_embeds" set "placement" = 'bottom' where "placement" <> 'bottom';`)
    this.addSql(`alter table "reports_embeds" alter column "placement" set default 'bottom';`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "reports_embeds" alter column "placement" set default 'after-header';`)
    this.addSql(`update "reports_embeds" set "placement" = 'after-header' where "placement" = 'bottom';`)
  }
}
