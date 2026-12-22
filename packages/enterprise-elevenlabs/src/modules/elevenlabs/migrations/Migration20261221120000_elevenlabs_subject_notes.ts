import { Migration } from '@mikro-orm/migrations';

export class Migration20261221120000_elevenlabs_subject_notes extends Migration {

  override name = 'Migration20261221120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "elevenlabs_agent_bindings" add column "write_subject_note" boolean not null default true;`);
    this.addSql(`alter table "elevenlabs_conversations" add column "subject_note_id" uuid null, add column "subject_note_claimed_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "elevenlabs_conversations" drop column "subject_note_id", drop column "subject_note_claimed_at";`);
    this.addSql(`alter table "elevenlabs_agent_bindings" drop column "write_subject_note";`);
  }

}
