import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261231120000_eval_case_mocks extends Migration {
  override name = 'Migration20261231120000_eval_case_mocks'

  override up(): void {
    this.addSql(`alter table "agent_eval_cases" add column if not exists "mocks" jsonb null;`)
    this.addSql(`alter table "agent_eval_cases" add column if not exists "mock_count" int not null default 0;`)
    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_eval_case', fields: [{ field: 'mocks' }] }))
  }

  override down(): void {
    this.addSql(`alter table "agent_eval_cases" drop column if exists "mocks";`)
    this.addSql(`alter table "agent_eval_cases" drop column if exists "mock_count";`)
  }
}
