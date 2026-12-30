import { Migration } from '@mikro-orm/migrations'

export class Migration20261230120000_eval_suite_min_pass_score extends Migration {
  override name = 'Migration20261230120000_eval_suite_min_pass_score'

  override up(): void {
    this.addSql(`alter table "agent_eval_suite_runs" add column if not exists "min_pass_score" real null;`)
  }

  override down(): void {
    this.addSql(`alter table "agent_eval_suite_runs" drop column if exists "min_pass_score";`)
  }
}
