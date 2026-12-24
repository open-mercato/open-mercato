import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261224120000_drop_agent_run_sessions extends Migration {
  override name = 'Migration20261224120000_drop_agent_run_sessions'

  override up(): void {
    this.addSql(`drop table if exists "agent_run_sessions";`)
    this.addSql(`
      do $$
      begin
        if to_regclass('encryption_maps') is not null then
          update "encryption_maps"
          set "deleted_at" = now(), "is_active" = false, "updated_at" = now()
          where "entity_id" = 'agent_orchestrator:agent_run_session'
            and "deleted_at" is null;
        end if;
      end $$;
    `)
  }

  override down(): void {
    this.addSql(
      `create table if not exists "agent_run_sessions" ("id" uuid not null default gen_random_uuid(), "session_token" varchar(100) not null, "agent_id" varchar(100) not null, "run_id" uuid null, "tenant_id" uuid not null, "organization_id" uuid not null, "outcome" jsonb null, "status" varchar(20) not null default 'pending', "expires_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`,
    )
    this.addSql(
      `alter table "agent_run_sessions" add constraint "agent_run_sessions_session_token_unique" unique ("session_token");`,
    )
    this.addSql(
      `create index "agent_run_sessions_tenant_org_idx" on "agent_run_sessions" ("tenant_id", "organization_id");`,
    )
    this.addSql(
      `create index "agent_run_sessions_expires_at_idx" on "agent_run_sessions" ("expires_at") where "expires_at" is not null;`,
    )
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_run_session',
        fields: [{ field: 'outcome' }],
      }),
    )
  }
}
