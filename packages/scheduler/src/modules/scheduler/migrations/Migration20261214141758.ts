import { Migration } from '@mikro-orm/migrations';

export class Migration20261214141758 extends Migration {

  override name = 'Migration20261214141758';

  override up(): void | Promise<void> {
    this.addSql(`alter table "scheduled_job_occurrences" add "resolved_at" timestamptz null, add "resolved_by_user_id" uuid null, add "resolution_outcome" text null;`);

    this.addSql(`alter table "scheduler_trigger_heartbeats" add "unclaimed_count" int null, add "oldest_unclaimed_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "scheduled_job_occurrences" drop column "resolved_at", drop column "resolved_by_user_id", drop column "resolution_outcome";`);

    this.addSql(`alter table "scheduler_trigger_heartbeats" drop column "unclaimed_count", drop column "oldest_unclaimed_at";`);
  }

}
