import { Migration } from '@mikro-orm/migrations'

// Adds the full-erasure write-barrier timestamp to forms_form_submission
// (privacy-coverage.md § Forms full-erasure mode). Nullable with no backfill:
// once set, save, submit, reopen, upload, and PDF regeneration refuse.
export class Migration20261215000000_forms_erased_at extends Migration {
  override up(): void {
    this.addSql(`alter table "forms_form_submission" add column if not exists "erased_at" timestamptz null;`)
  }

  override down(): void {
    this.addSql(`alter table "forms_form_submission" drop column if exists "erased_at";`)
  }
}
