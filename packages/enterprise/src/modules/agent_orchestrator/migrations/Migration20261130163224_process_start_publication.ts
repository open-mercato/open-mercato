import { Migration } from '@mikro-orm/migrations';

export class Migration20261130163224_process_start_publication extends Migration {

  override name = 'Migration20261130163224';

  override up(): void | Promise<void> {
    this.addSql(`alter table "process_instances" add "start_publish_after" timestamptz null, add "start_event_published_at" timestamptz null, add "starter_enqueued_at" timestamptz null;`);
    this.addSql(`create index "process_instances_start_publication_due_idx" on "process_instances" ("start_publish_after", "id") where "start_publish_after" is not null and "deleted_at" is null and "status" = 'running';`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "process_instances_start_publication_due_idx";`);
    this.addSql(`alter table "process_instances" drop column "start_publish_after", drop column "start_event_published_at", drop column "starter_enqueued_at";`);
  }

}
