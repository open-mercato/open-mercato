import { Migration } from '@mikro-orm/migrations';

export class Migration20261223120000_ai_mcp_tool_policies extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table "ai_mcp_tool_policies" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "tool_name" text not null, "mutation_mode" text not null, "updated_by_user_id" uuid null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "ai_mcp_tool_policies_pkey" primary key ("id"), constraint "ai_mcp_tool_policies_mutation_mode_chk" check ("mutation_mode" in ('deny', 'approval', 'direct')));`);
    this.addSql(`create unique index "ai_mcp_tool_policies_tenant_org_tool_uq" on "ai_mcp_tool_policies" ("tenant_id", "organization_id", "tool_name") where "organization_id" is not null and "deleted_at" is null;`);
    this.addSql(`create unique index "ai_mcp_tool_policies_tenant_tool_null_org_uq" on "ai_mcp_tool_policies" ("tenant_id", "tool_name") where "organization_id" is null and "deleted_at" is null;`);
    this.addSql(`create index "ai_mcp_tool_policies_tenant_org_active_idx" on "ai_mcp_tool_policies" ("tenant_id", "organization_id", "deleted_at");`);
    this.addSql(`create index "ai_mcp_tool_policies_tenant_org_updated_idx" on "ai_mcp_tool_policies" ("tenant_id", "organization_id", "updated_at" desc);`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "ai_mcp_tool_policies" cascade;`);
  }

}
