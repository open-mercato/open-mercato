import { Migration } from '@mikro-orm/migrations';

const UUID_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ISO_INSTANT_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$';

/**
 * Trace content retention cursors and OTel export outcomes move out of core
 * `module_configs` into their own tables. Well-formed retention cursors are
 * copied over so the sweep resumes where it stopped; the old cursor rows and
 * the single-slot `otel_export_health` rows are then deleted. Both
 * `module_configs` statements are `to_regclass`-guarded, so an installation
 * without the configs table is a no-op.
 */
export class Migration20261215120000_agent_trace_exports_retention_cursors extends Migration {

  override name = 'Migration20261215120000';

  override up(): void | Promise<void> {
    this.addSql(`create table "agent_trace_content_retention_cursors" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "source" varchar(32) not null, "cursor_created_at" timestamptz null, "cursor_row_id" uuid null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "agent_trace_content_retention_cursors" add constraint "agent_trace_content_retention_cursors_scope_uq" unique ("tenant_id", "organization_id", "source");`);

    this.addSql(`create table "agent_trace_exports" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "agent_run_id" uuid null, "destination_id" varchar(200) null, "status" varchar(20) not null, "error_code" varchar(100) null, "attempts" int not null default 1, "exported_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "agent_trace_exports_scope_created_idx" on "agent_trace_exports" ("tenant_id", "organization_id", "created_at" desc);`);
    this.addSql(`create index "agent_trace_exports_org_run_created_idx" on "agent_trace_exports" ("organization_id", "agent_run_id", "created_at" desc);`);
    this.addSql(`create index "agent_trace_exports_scope_status_created_idx" on "agent_trace_exports" ("tenant_id", "organization_id", "status", "created_at" desc);`);

    this.addSql(`
      do $$
      declare
        cursor_row record;
      begin
        if to_regclass('public.module_configs') is not null then
          for cursor_row in
            select mc."tenant_id", mc."name", mc."value_json"::jsonb as "value"
            from "module_configs" mc
            where mc."module_id" = 'agent_orchestrator'
              and mc."tenant_id" is not null
              and mc."name" ~ '^trace_content_retention_cursor:${UUID_PATTERN}:(llm_span|context_bundle)$'
              and jsonb_typeof(mc."value_json"::jsonb) = 'object'
              and (mc."value_json"::jsonb ->> 'rowId') ~ '^${UUID_PATTERN}$'
              and (mc."value_json"::jsonb ->> 'createdAt') ~ '${ISO_INSTANT_PATTERN}'
          loop
            begin
              insert into "agent_trace_content_retention_cursors"
                ("tenant_id", "organization_id", "source", "cursor_created_at", "cursor_row_id", "created_at", "updated_at")
              values (
                cursor_row."tenant_id",
                split_part(cursor_row."name", ':', 2)::uuid,
                split_part(cursor_row."name", ':', 3),
                (cursor_row."value" ->> 'createdAt')::timestamptz,
                (cursor_row."value" ->> 'rowId')::uuid,
                now(),
                now()
              )
              on conflict ("tenant_id", "organization_id", "source") do nothing;
            exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then
              null;
            end;
          end loop;

          delete from "module_configs"
          where "module_id" = 'agent_orchestrator'
            and ("name" like 'trace\\_content\\_retention\\_cursor:%' or "name" = 'otel_export_health');
        end if;
      end $$;
    `);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "agent_trace_exports" cascade;`);
    this.addSql(`drop table if exists "agent_trace_content_retention_cursors" cascade;`);
  }

}
